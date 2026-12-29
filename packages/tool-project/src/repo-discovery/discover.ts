/**
 * Discovery for one harness: each repository bound to it is synced (a hosted one) and
 * collected, the issues a person picked or adopted are read, and what was read is recorded
 * in the project store. It runs in-process wherever it is called (Home, the CLI, a
 * harness's `SourcesRefresh`), as library code over git objects and files: no workspace job
 * and no harness code.
 *
 * A binding the build also declares in `repositories:` syncs as the build declares it (its
 * base and host); any other hosted binding syncs against its own server: the one its
 * connection was added for, or the one its lease names. Its base is the one its connection
 * records, or the remote's default branch, read once and recorded. A local folder is read in
 * place and never synced, and only at the path that was added, never through a link.
 *
 * One deadline covers a whole discovery: every git call, issue read and check is given it,
 * and it is asked about between any two directories, files and commits of a folder. What was
 * read by then is recorded; a repository that was not is left
 * out, and its sync says the check took too long. The harness's usage file, when a person
 * connected one, is read last, under the same deadline.
 */
import type { ConnectionBinding } from "@crewhaus/control-records";
import {
  readConnectionBindings,
  readProjectUsage,
  writeConnectionBindings,
} from "@crewhaus/control-records";
import {
  type CredentialProvider,
  GITHUB_SERVER,
  codehostServerOf,
  githubApiBaseAt,
  leaseProblem,
  readLease,
  refreshVerb,
} from "@crewhaus/tool-codehost/credentials";
import { getIssue } from "@crewhaus/tool-codehost/issues";
import { parseRepoName, withPullsCall } from "@crewhaus/tool-codehost/pulls";
import { type AdoptRead, type AdoptedText, openWorkStore } from "@crewhaus/tool-work/work-items";
import {
  type BindingsFile,
  type EngineActor,
  type GitPort,
  type RepositoryBinding,
  type SyncBinding,
  bindingConnectionRemoved,
  cloneReader,
  connectionCredential,
  createWorkspaceEngine,
  credentialValues,
  harnessHangarRoot,
  removedConnectionMessage,
} from "@crewhaus/tool-work/workspace";
import {
  type Classify,
  type Collected,
  type IssueRead,
  type ManifestEntry,
  type ProjectMapData,
  collectIssues,
  collectRepository,
  omission,
} from "./collect";
import { withinSignal } from "./deadline";
import { type Place, askedWithin, folderAt } from "./identity";
import { DISCOVER_DEADLINE_MS, type RepositoryCaps, WHY } from "./rules";
import { type ProjectActor, projectStore } from "./store";
import { collectUsage } from "./usage";

/**
 * GitHub's own API and git origins, `@crewhaus/tool-codehost/credentials`'s: where a binding
 * is reached when neither the build nor its connection names a server. The spec's `repositories:` defaults are the
 * same two (a test holds them equal).
 */
export { GITHUB_SERVER };

/** Why nothing of a folder was read: the manifest's reason, and its binding's words. */
const FOLDER_WHY = Object.freeze({
  "timed-out": WHY.late,
  "outside-root": WHY.otherFolder,
  unreadable: WHY.closedFolder,
});

/** The reason a folder is not read, from what is at its path; none came before the deadline. */
const notRead = (place: Exclude<Place, "same"> | undefined): keyof typeof FOLDER_WHY =>
  place === undefined ? "timed-out" : place === "other" ? "outside-root" : "unreadable";

/** How long a folder may take to say it is still where it was added, once it was read. */
const IDENTITY_MS = 5_000;

/** The longest one issue read may take. */
const ISSUE_TIMEOUT_MS = 30_000;

/** Where a hosted repository is reached, and how. */
export type HostDeps = {
  /** The harness's own environment: the variables a credential is read from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * What the build declares: its repositories, their servers and its token variable. Home and
   * the CLI pass the active build's, or why they can't be used (`problem`): a step that needed
   * them answers with that. A harness's own tool passes what its process was started with.
   */
  readonly build: BindingsFile | { readonly problem: string } | undefined;
  readonly provider?: CredentialProvider;
  /** The code host for a binding that names no server of its own, when it is not GitHub's. */
  readonly server?: { readonly api: string; readonly git: string };
  /** Admit a loopback host, as a binding that declares its host private does. */
  readonly allowPrivateTarget?: true;
  readonly signal?: AbortSignal;
  /**
   * Home's root, whose connection log decides whether a binding still stands. Home and the
   * CLI pass theirs; by default it is the Home that `env` names and that lists this harness.
   */
  readonly hangarRoot?: string;
  readonly now?: () => number;
};

/** The bindings of `deps`, when there are any that can be used. */
function declaredBy({ build }: Pick<HostDeps, "build">): BindingsFile | undefined {
  return build !== undefined && "problem" in build ? undefined : build;
}

/** The Home whose log governs `harnessDir`, as {@link HostDeps.hangarRoot} says. */
function homeRootOf(harnessDir: string, deps: HostDeps): string | undefined {
  return deps.hangarRoot ?? harnessHangarRoot(harnessDir, deps.env);
}

export type DiscoverDeps = HostDeps & {
  readonly actor: ProjectActor;
  readonly git?: GitPort;
  readonly classify?: Classify;
  readonly caps?: Partial<RepositoryCaps>;
  readonly now?: () => number;
  /** The whole discovery's deadline; {@link DISCOVER_DEADLINE_MS} from its start by default. */
  readonly deadlineSignal?: AbortSignal;
};

export type DiscoverRefusal = {
  readonly ok: false;
  readonly code: "unsupported" | "unavailable" | "invalid" | "not_found" | "precondition_failed";
  readonly reason: string;
  readonly message: string;
  readonly verb?: string;
};

/** How one binding's part of a discovery went. */
export type BindingOutcome = {
  readonly name: string;
  readonly provider: "github" | "local";
  readonly sync: "ok" | "failed" | "not-needed";
  readonly why?: string;
};

export type DiscoverAnswer =
  | {
      readonly ok: true;
      readonly bindings: readonly BindingOutcome[];
      readonly included: number;
      readonly omitted: number;
      readonly sources: number;
    }
  | DiscoverRefusal;

const NO_BINDING: DiscoverRefusal = {
  ok: false,
  code: "unsupported",
  reason: "needs_connection",
  message: "No repository is connected to this harness.",
  verb: "crewhaus repo bind",
};

/** The server a binding is reached at: its two origins, and the base its API answers at. */
type BoundServer = { readonly api: string; readonly git: string; readonly apiBase: string };

/**
 * The server of a binding the build does not declare: the one its connection was added for,
 * or, for a GitHub App's repository, the one its lease names. With no lease there is no
 * saying where it is, so nothing is reached. Only a binding that names no server is read
 * from `deps.server`, or GitHub's own.
 */
function ownServerOf(
  harnessDir: string,
  name: string,
  binding: ConnectionBinding,
  deps: HostDeps,
): BoundServer | { readonly problem: string } {
  const at = (api: string, apiBase: string): BoundServer | { readonly problem: string } => {
    const server = codehostServerOf(api);
    return server === undefined
      ? { problem: `The server ${name} is bound to is not one this version reads.` }
      : { api: server.api, git: server.git, apiBase };
  };
  if (binding.credentialRef?.kind === "installation") {
    const read = readLease(harnessDir, name);
    if (read.state === "present") return at(read.lease.apiBase, read.lease.apiBase);
    const says = leaseProblem(read, (deps.now ?? Date.now)())?.says ?? "has not been issued yet";
    return { problem: `GitHub access for ${name} ${says}. Run: ${refreshVerb(harnessDir)}` };
  }
  if (binding.apiOrigin !== undefined) {
    return at(binding.apiOrigin, githubApiBaseAt(binding.apiOrigin));
  }
  const server = deps.server ?? GITHUB_SERVER;
  return { ...server, apiBase: server.api };
}

/** The binding a sync takes: the build's when it declares the name, else one built from the connection. */
function syncBindingOf(
  harnessDir: string,
  name: string,
  binding: ConnectionBinding,
  declared: BindingsFile | undefined,
  deps: HostDeps,
): SyncBinding | { readonly problem: string } {
  const built = declared?.repositories.find((r) => r.name === name);
  if (built !== undefined) return built;
  const server = ownServerOf(harnessDir, name, binding, deps);
  if ("problem" in server) return server;
  return {
    name,
    host: "github",
    repo: binding.repo as string,
    ...(binding.base !== undefined ? { base: binding.base } : {}),
    branchPrefix: "crewhaus/",
    checks: [],
    checkTimeoutMs: 600_000,
    pullRequests: {
      draft: true,
      maxFiles: 20,
      maxLines: 800,
      revalidate: "rebase",
      require: ["acceptance"],
    },
    server: { api: server.api, git: server.git },
    ...(deps.allowPrivateTarget === true ? { allowPrivateTarget: true as const } : {}),
  };
}

/** Write what one sync found to the binding, guarded by the file's revision (twice at most). */
async function recordSync(
  harnessDir: string,
  name: string,
  change: Partial<ConnectionBinding>,
): Promise<void> {
  for (let tries = 0; tries < 2; tries += 1) {
    const read = readConnectionBindings(harnessDir);
    if (read.state !== "present") return;
    const current = read.file.bindings[name];
    if (current === undefined) return;
    const { why: _why, ...rest } = current;
    const next: ConnectionBinding = { ...rest, ...change };
    const wrote = await writeConnectionBindings(
      harnessDir,
      { set: name, binding: next },
      { expectedRev: read.file.rev },
    );
    if (wrote.ok || wrote.code !== "conflict") return;
  }
}

export type SyncResult =
  | { readonly ok: true; readonly baseSha: string; readonly base: string }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly why?: string };

/**
 * Bring one hosted binding's managed clone up to date with its base, and record the result
 * on the binding (`syncedAt`, `headSha`, `sync`, `why`, the last time a check went well, and
 * a base learned from the remote). A sync its signal ends is recorded failed, and stays so
 * whatever the engine answers afterwards.
 */
export async function syncBinding(
  harnessDir: string,
  name: string,
  deps: HostDeps & {
    readonly actor: EngineActor;
    readonly git?: GitPort;
    readonly now?: () => number;
    readonly cmd?: string;
  },
): Promise<SyncResult> {
  const read = readConnectionBindings(harnessDir);
  if (read.state !== "present") {
    return { ok: false, code: "unsupported", message: NO_BINDING.message };
  }
  const binding = read.file.bindings[name];
  if (binding === undefined) {
    return { ok: false, code: "not_found", message: `No repository is bound as ${name}.` };
  }
  if (binding.provider !== "github") {
    return {
      ok: false,
      code: "unsupported",
      message: "A local folder is read in place; it has nothing to sync.",
    };
  }
  const hangarRoot = homeRootOf(harnessDir, deps);
  if (bindingConnectionRemoved(harnessDir, name, hangarRoot)) {
    return { ok: false, code: "precondition_failed", message: removedConnectionMessage(name) };
  }
  const now = deps.now ?? Date.now;
  const declared = declaredBy(deps);
  const engine = createWorkspaceEngine({
    harnessDir,
    bindings: () => deps.build,
    env: deps.env,
    ...(hangarRoot !== undefined ? { hangarRoot } : {}),
    ...(deps.git !== undefined ? { git: deps.git } : {}),
    ...(deps.provider !== undefined ? { provider: deps.provider } : {}),
    now,
  });
  const target = syncBindingOf(harnessDir, name, binding, declared, deps);
  type Answer =
    | Awaited<ReturnType<typeof engine.sync>>
    | {
        readonly ok: false;
        readonly code: string;
        readonly message: string;
        readonly why?: string;
      };
  let answer: Answer;
  try {
    answer =
      "problem" in target
        ? { ok: false, code: "credential_unavailable", message: target.problem }
        : await withinSignal<Answer, Answer>(
            deps.signal,
            () =>
              engine.sync(target, {
                actor: deps.actor,
                ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
              }),
            () => ({ ok: false, code: "unavailable", message: WHY.late }),
          );
  } catch (err) {
    answer = { ok: false, code: "unsupported_host", message: (err as Error).message };
  }
  const at = new Date(now()).toISOString();
  const cmd = deps.cmd !== undefined ? { syncCmd: deps.cmd } : {};
  if (!answer.ok) {
    await recordSync(harnessDir, name, {
      syncedAt: at,
      sync: "failed",
      why: answer.message.slice(0, 300),
      ...cmd,
    });
    return {
      ok: false,
      code: answer.code,
      message: answer.message,
      ...(answer.why !== undefined ? { why: answer.why } : {}),
    };
  }
  const builtDeclares = declared?.repositories.some((r) => r.name === name) === true;
  await recordSync(harnessDir, name, {
    syncedAt: at,
    okAt: at,
    headSha: answer.baseSha,
    sync: "ok",
    clone: `.crewhaus/workspaces/${name}`,
    ...(builtDeclares || binding.base !== undefined ? {} : { base: answer.base }),
    ...cmd,
  });
  return answer;
}

function hangarRootField(harnessDir: string, deps: HostDeps): { readonly hangarRoot?: string } {
  const root = homeRootOf(harnessDir, deps);
  return root !== undefined ? { hangarRoot: root } : {};
}

/** A reader of one binding's issues on its code host, through tool-codehost's `./issues`. */
function issueReader(
  harnessDir: string,
  repo: string,
  name: string | undefined,
  binding: ConnectionBinding | undefined,
  declared: RepositoryBinding | undefined,
  deps: HostDeps,
): (number: number) => Promise<IssueRead | { readonly problem: string }> {
  return async (number) => {
    const parsed = parseRepoName(repo);
    if (parsed === undefined) return { problem: "a repository is owner/name" };
    const provider =
      deps.provider ??
      connectionCredential(harnessDir, name ?? "", {
        build: deps.build,
        env: deps.env,
        repo,
        purpose: "read",
        ...hangarRootField(harnessDir, deps),
      }).provider;
    let server: BoundServer;
    if (declared !== undefined) server = { ...declared.server, apiBase: declared.server.api };
    else if (binding !== undefined && name !== undefined) {
      const own = ownServerOf(harnessDir, name, binding, deps);
      if ("problem" in own) return own;
      server = own;
    } else return { problem: "no binding says which server it is on" };
    const credential = await provider({ origins: [server.api], repo });
    if (!credential.ok) return { problem: credential.message };
    try {
      const answer = await withPullsCall(
        {
          apiBase: server.apiBase,
          token: credential.token,
          timeoutMs: ISSUE_TIMEOUT_MS,
          ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
          ...(declared?.allowPrivateTarget === true || deps.allowPrivateTarget === true
            ? { allowLoopback: true }
            : {}),
        },
        (c) => getIssue(c, parsed, number),
      );
      if (!answer.ok) return { problem: answer.message };
      return {
        number,
        title: answer.issue.title,
        body: answer.issue.body,
        ...(answer.issue.createdAt !== undefined ? { createdAt: answer.issue.createdAt } : {}),
        ...(answer.issue.updatedAt !== undefined ? { updatedAt: answer.issue.updatedAt } : {}),
        ...(answer.issue.htmlUrl !== undefined ? { htmlUrl: answer.issue.htmlUrl } : {}),
      };
    } catch (err) {
      return { problem: (err as Error).message };
    }
  };
}

const ISSUE_REF_RE = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,9})$/;

/**
 * The binding a hosted repository is bound under in this harness, and the build's, if it
 * declares that name. The build's own entry stands alone only for a repository nothing here
 * binds: another name of the build's for the same `owner/name` may be on another server.
 */
export function bindingForRepo(
  harnessDir: string,
  repo: string,
  build: BindingsFile | undefined,
):
  | {
      readonly name?: string;
      readonly binding?: ConnectionBinding;
      readonly declared?: RepositoryBinding;
    }
  | undefined {
  const read = readConnectionBindings(harnessDir);
  const bound =
    read.state === "present"
      ? Object.entries(read.file.bindings).find(
          ([, b]) => b.provider === "github" && b.repo === repo,
        )
      : undefined;
  const built = build?.repositories.find(
    (r) => r.repo === repo && (bound === undefined || r.name === bound[0]),
  );
  if (bound === undefined && built === undefined) return undefined;
  const name = bound?.[0] ?? built?.name;
  return {
    ...(name !== undefined ? { name } : {}),
    ...(bound !== undefined ? { binding: bound[1] } : {}),
    ...(built !== undefined ? { declared: built } : {}),
  };
}

/**
 * The words of one issue for an adoption, `github-issue:<owner>/<repo>#<n>` named as
 * `owner/repo#n`: its title, its body as what's asked and as the source's excerpt, and its
 * page, all at origin `source`. The work store cuts each to its own bound.
 */
export function issueSource(harnessDir: string, ref: string, deps: HostDeps): AdoptRead {
  return async () => {
    const match = ISSUE_REF_RE.exec(ref);
    if (match === null) {
      return {
        ok: false,
        code: "invalid",
        reason: "invalid_field",
        message: "An issue is named owner/repo#<n>.",
        field: "source",
      };
    }
    const repo = match[1] as string;
    const number = Number(match[2]);
    const found = bindingForRepo(harnessDir, repo, declaredBy(deps));
    if (found === undefined && deps.build !== undefined && "problem" in deps.build) {
      return {
        ok: false,
        code: "unavailable",
        reason: "no_bindings",
        message: deps.build.problem,
      };
    }
    if (found === undefined) {
      return {
        ok: false,
        code: "unsupported",
        reason: "needs_connection",
        message:
          "Adopting an issue needs a repository connection. Bind the repository first: crewhaus repo bind",
      };
    }
    const read = await issueReader(
      harnessDir,
      repo,
      found.name,
      found.binding,
      found.declared,
      deps,
    )(number);
    if ("problem" in read) {
      return {
        ok: false,
        code: "unavailable",
        reason: "issue_unreadable",
        message: `The issue could not be read: ${read.problem}`,
      };
    }
    const url = read.htmlUrl;
    const text: AdoptedText = {
      title: read.title,
      ...(read.body.trim() !== "" ? { goal: read.body, excerpt: read.body } : {}),
      ...(url !== undefined ? { url } : {}),
      kind: "request",
      origin: "source",
    };
    return text;
  };
}

/** The issues of `repo` that people adopted as work items: they are project sources too. */
function adoptedIssues(harnessDir: string, repo: string): number[] {
  const store = openWorkStore(harnessDir);
  const fold = store.fold();
  if (!fold.ok) return [];
  const out: number[] = [];
  for (const item of fold.items.values()) {
    if (item.sourceKind !== "github-issue") continue;
    const ref = store.revision(item.id, 1)?.source?.ref;
    const match = ref === undefined ? null : ISSUE_REF_RE.exec(ref);
    if (match !== null && match[1] === repo) out.push(Number(match[2]));
  }
  return out;
}

function merge(parts: readonly Collected[]): Collected {
  return {
    included: parts.flatMap((p) => p.included),
    omitted: parts.flatMap((p) => p.omitted),
    excerpts: parts.flatMap((p) => p.excerpts),
  };
}

/**
 * Discover this harness's project: sync and collect each bound repository (or the one named
 * `only`), read the issues a person picks now (`<binding>#<n>`, at most 20) and those picked
 * or adopted before, and record it all. A harness with no binding is refused, naming the
 * command that binds one. A binding whose connection was removed is never read: it is its
 * own row of the answer, with the reason, and the others go on; named by `only` or by a
 * picked issue, it is refused.
 */
export async function discoverProject(
  harnessDir: string,
  deps: DiscoverDeps & { readonly only?: string; readonly issues?: readonly string[] },
): Promise<DiscoverAnswer> {
  const read = readConnectionBindings(harnessDir);
  if (read.state === "unreadable") {
    return { ok: false, code: "unavailable", reason: "bindings_unreadable", message: read.reason };
  }
  const bindings = read.state === "present" ? read.file.bindings : {};
  // A harness with a usage file and no repository still has something to read.
  if (Object.keys(bindings).length === 0 && readProjectUsage(harnessDir).state !== "present") {
    return NO_BINDING;
  }
  const names = Object.keys(bindings)
    .filter((n) => deps.only === undefined || n === deps.only)
    .sort();
  const hangarRoot = homeRootOf(harnessDir, deps);
  const removed = new Set(names.filter((n) => bindingConnectionRemoved(harnessDir, n, hangarRoot)));
  const gone = [...removed].find(
    (n) => n === deps.only || deps.issues?.some((pick) => pick.startsWith(`${n}#`)) === true,
  );
  if (gone !== undefined) {
    return {
      ok: false,
      code: "precondition_failed",
      reason: "connection_removed",
      message: removedConnectionMessage(gone),
    };
  }
  if (names.length === 0 && deps.only !== undefined) {
    return {
      ok: false,
      code: "not_found",
      reason: "binding_unknown",
      message: `No repository is bound as ${deps.only}.`,
    };
  }
  const picks = new Map<string, number[]>();
  for (const pick of deps.issues ?? []) {
    const m = /^([a-z][a-z0-9-]{0,39})#([1-9][0-9]{0,9})$/.exec(pick);
    if (m === null || bindings[m[1] as string] === undefined) {
      return {
        ok: false,
        code: "invalid",
        reason: "invalid_field",
        message: `${pick} names no bound repository's issue.`,
      };
    }
    picks.set(m[1] as string, [...(picks.get(m[1] as string) ?? []), Number(m[2])]);
  }
  const now = deps.now ?? Date.now;
  const store = projectStore(harnessDir, { now });
  const signal = AbortSignal.any([
    deps.deadlineSignal ?? AbortSignal.timeout(DISCOVER_DEADLINE_MS),
    ...(deps.signal !== undefined ? [deps.signal] : []),
  ]);
  const values = credentialValues(deps.env);
  const declared = declaredBy(deps);
  const isExcluded = await store.exclusions();
  const parts: Collected[] = [];
  const maps: Record<string, ProjectMapData> = {};
  const outcomes: BindingOutcome[] = [];
  const cmd = deps.actor.cmd !== undefined ? { syncCmd: deps.actor.cmd } : {};
  for (const name of names) {
    const binding = bindings[name] as ConnectionBinding;
    /** Nothing of it was read: its own row says why, and so does its line in the manifest. */
    const unread = (why: string): void => {
      outcomes.push({ name, provider: binding.provider, sync: "failed", why });
      const left = omission(
        { kind: "file", binding: name, ref: "(the repository)" },
        why === WHY.late ? "timed-out" : "unreadable",
      );
      parts.push({ included: [], omitted: [left], excerpts: [] });
    };
    if (removed.has(name)) {
      unread(removedConnectionMessage(name));
      continue;
    }
    const policy = {
      binding: name,
      values,
      signal,
      ...(deps.classify !== undefined ? { classify: deps.classify } : {}),
      ...(deps.caps !== undefined ? { caps: deps.caps } : {}),
      ...(deps.git !== undefined ? { git: deps.git } : {}),
      excluded: (kind: Parameters<typeof store.isExcluded>[0]["kind"], ref: string) =>
        isExcluded({ kind, binding: name, ref }),
    };
    if (binding.provider === "local") {
      const folder = binding.path as string;
      const failed = async (why: string): Promise<void> => {
        const at = new Date(now()).toISOString();
        await recordSync(harnessDir, name, { syncedAt: at, sync: "failed", why, ...cmd });
        outcomes.push({ name, provider: "local", sync: "failed", why });
      };
      const none = async (reason: keyof typeof FOLDER_WHY): Promise<void> => {
        const left = omission({ kind: "file", binding: name, ref: "(the folder)" }, reason);
        parts.push({ included: [], omitted: [left], excerpts: [] });
        await failed(FOLDER_WHY[reason]);
      };
      const before = await askedWithin(signal, folder, folderAt);
      if (before !== "same") {
        await none(notRead(before));
        continue;
      }
      const collected = await collectRepository({ kind: "folder", root: folder }, policy);
      // Asked again now that it was read: what was read of any other folder is not kept.
      const after = await askedWithin(AbortSignal.timeout(IDENTITY_MS), folder, folderAt);
      if (collected.elsewhere || after !== "same") {
        await none(collected.elsewhere || after === "same" ? "outside-root" : notRead(after));
        continue;
      }
      if (collected.unreadable) {
        await none("unreadable");
        continue;
      }
      parts.push(collected);
      if (collected.timedOut) {
        await failed(WHY.late);
        continue;
      }
      maps[name] = collected.map;
      const at = new Date(now()).toISOString();
      await recordSync(harnessDir, name, { syncedAt: at, okAt: at, sync: "ok", ...cmd });
      outcomes.push({ name, provider: "local", sync: "not-needed" });
      continue;
    }
    const synced = await syncBinding(harnessDir, name, {
      ...deps,
      signal,
      actor: { by: deps.actor.by, via: "system", role: "system" },
      ...(deps.actor.cmd !== undefined ? { cmd: deps.actor.cmd } : {}),
    });
    if (!synced.ok) {
      unread(synced.message);
      continue;
    }
    const collected = await collectRepository(
      {
        kind: "clone",
        reader: cloneReader(harnessDir, name, {
          ...(deps.git !== undefined ? { git: deps.git } : {}),
          signal,
          // The build's token variable is dropped from every child, like a connection's.
          ...(declared?.tokenEnv !== undefined ? { tokenEnv: declared.tokenEnv } : {}),
        }),
        sha: synced.baseSha,
      },
      policy,
    );
    parts.push(collected);
    let timedOut = collected.timedOut;
    // No list of its files is no map of them: the one it had stays.
    if (!timedOut && !collected.unreadable) maps[name] = collected.map;
    const repo = binding.repo as string;
    // Adopted issues first, then this discovery's picks, then earlier picks newest first:
    // the cap leaves out the oldest picks, never an adoption or what a person just picked.
    const numbers = [
      ...adoptedIssues(harnessDir, repo),
      ...(picks.get(name) ?? []),
      ...[...(store.picks().issues[name] ?? [])].sort((a, b) => b - a),
    ];
    if (numbers.length > 0) {
      const built = declared?.repositories.find((r) => r.name === name);
      const read = issueReader(harnessDir, repo, name, binding, built, {
        ...deps,
        signal,
      });
      const issues = await collectIssues(name, numbers, { ...policy, read });
      parts.push(issues);
      timedOut ||= issues.timedOut;
    }
    const why = timedOut ? WHY.late : collected.unreadable ? WHY.unlisted : undefined;
    if (why !== undefined) {
      // The clone is current, so its last good check stands; reading it was cut short.
      const at = new Date(now()).toISOString();
      await recordSync(harnessDir, name, { syncedAt: at, sync: "failed", why });
      outcomes.push({ name, provider: "github", sync: "failed", why });
    } else outcomes.push({ name, provider: "github", sync: "ok" });
  }
  const usage = await collectUsage(harnessDir, {
    now,
    values,
    signal,
    ...(deps.classify !== undefined ? { classify: deps.classify } : {}),
    excluded: (kind, ref) => isExcluded({ kind, ref }),
  });
  if (usage !== undefined) parts.push(usage.collected);
  // Recording runs whether or not the deadline passed: what was read by then is kept.
  const merged = merge(parts);
  const recorded = await store.record(merged, deps.actor);
  if (!recorded.ok) {
    return {
      ok: false,
      code: "unavailable",
      reason: "record_unwritable",
      message: recorded.reason,
    };
  }
  await usage?.keep();
  // A repository whose files were not listed this time keeps the map it had.
  const earlier = store.map()?.maps ?? {};
  for (const name of Object.keys(bindings)) {
    const before = earlier[name];
    if (maps[name] === undefined && before !== undefined) maps[name] = before;
  }
  store.writeMap(maps);
  for (const [name, numbers] of picks) store.addPicks(name, numbers);
  return {
    ok: true,
    bindings: outcomes,
    included: merged.included.length,
    omitted: merged.omitted.length,
    sources: recorded.sources,
  };
}
