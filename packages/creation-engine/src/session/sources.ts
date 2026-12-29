/**
 * The source tray, and discovery over it.
 *
 * A source is a connected repository, a folder on Home's computer, a link, or an upload.
 * Discovery reads each one that is included, through tool-project's collector: every chunk
 * is classified as source material, then side by side, before anything is stored, and a
 * source holding instructions is stored as the redaction notice. Links are read through
 * tool-fetch's guarded GET: a link to a private address is never requested. Nothing here
 * creates a project store; a harness does not exist yet.
 */
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type ConnectionCredentialRef,
  PROJECT_OMISSION_REASONS,
  mintId,
} from "@crewhaus/control-contract";
import {
  type ConnectionBinding,
  readConnectionBindings,
  writeConnectionBindings,
} from "@crewhaus/control-records";
import { guardedGet } from "@crewhaus/tool-fetch";
import {
  type Classify,
  type Collected,
  type Excerpt,
  collectDocuments,
  collectRepository,
  collectText,
  syncBinding,
} from "@crewhaus/tool-project/repo-discovery";
import type { GitPort } from "@crewhaus/tool-work/workspace";
import { cloneReader } from "@crewhaus/tool-work/workspace";
import { isUnder } from "../contained";
import { isFolder, keptExcerpts, sourceOf } from "../source-of";
import { htmlText } from "./html-text";
import {
  type ExcerptRow,
  SessionError,
  type SourceRead,
  type SourceRow,
  readExcerpts,
  readResources,
  readSources,
  recordResource,
  sessionPaths,
  updateSources,
  writeExcerpts,
} from "./store";

/** The most a fetched page may hold. */
export const LINK_MAX_BYTES = 2 * 1024 * 1024;
/** How many repositories, folders and links one session reads. */
export const MAX_SOURCES = 50;
/** The longest a link read may take. */
export const LINK_TIMEOUT_MS = 20_000;

const BINDING_RE = /^[a-z][a-z0-9-]{0,39}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/;

export type SourceAdd =
  | {
      readonly kind: "repo";
      /** The connection's id and the name it is read under. */
      readonly connection: string;
      readonly binding: string;
      readonly provider: "github" | "local";
      /** `owner/name` for a hosted repository; the folder for a local one. */
      readonly target: string;
    }
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "url"; readonly url: string };

/** Whether a real folder holds Home's own records, or sits among them. */
function amongRecords(root: string, real: string): boolean {
  const home = realpathSync(dirname(root));
  return isUnder(home, real) || isUnder(real, home);
}

/**
 * A folder a person may add: an absolute path to a real folder that neither holds Home's own
 * records nor sits among them. Answers its real path.
 */
function localFolder(root: string, path: string): string {
  if (path.trim() === "" || path.includes("\u0000") || !isAbsolute(path)) {
    throw new SessionError("invalid", "Give the folder's full path.");
  }
  let real: string;
  let records: boolean;
  try {
    real = realpathSync(path);
    records = amongRecords(root, real);
  } catch {
    throw new SessionError("invalid", "That folder cannot be read.");
  }
  if (records) {
    throw new SessionError("invalid", "That folder holds Home's own records. Pick another one.");
  }
  return real;
}

/**
 * Why a folder that was added is not read now, or `undefined`. Asked again right before every
 * read: the path has to be the folder that was added, and still hold none of Home's records.
 */
function folderProblem(root: string, target: string): "unreadable" | "outside-root" | undefined {
  try {
    const real = realpathSync(target);
    return real !== target || amongRecords(root, real) ? "outside-root" : undefined;
  } catch {
    return "unreadable";
  }
}

/**
 * Add a source to the tray, included. Adding one that is already there includes it again and
 * lets the next discovery read it, so a person can undo leaving it out.
 */
export function addSource(root: string, crs: string, add: SourceAdd, now?: () => Date): SourceRow {
  const at = (now ?? (() => new Date()))().toISOString();
  let row: SourceRow;
  if (add.kind === "repo") {
    if (!BINDING_RE.test(add.binding))
      throw new SessionError(
        "invalid",
        "A repository's name is lowercase letters, digits and dashes.",
      );
    if (add.provider === "github" && !REPO_RE.test(add.target)) {
      throw new SessionError("invalid", "A repository is owner/name.");
    }
    row = {
      id: mintId("csrc"),
      ref: `repo:${add.binding}`,
      kind: "repo",
      included: true,
      connection: add.connection,
      binding: add.binding,
      target: add.provider === "local" ? localFolder(root, add.target) : add.target,
      ...(add.provider === "local" ? { name: "local" } : {}),
      addedAt: at,
    };
  } else if (add.kind === "path") {
    const folder = localFolder(root, add.path);
    row = {
      id: mintId("csrc"),
      ref: `path:${folder}`,
      kind: "path",
      included: true,
      target: folder,
      addedAt: at,
    };
  } else {
    let url: URL;
    try {
      url = new URL(add.url);
    } catch {
      throw new SessionError("invalid", "That is not a link.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new SessionError("invalid", "Only http and https links are read.");
    }
    if (url.username !== "" || url.password !== "") {
      throw new SessionError("invalid", "Give the link without a user name or password in it.");
    }
    row = {
      id: mintId("csrc"),
      ref: `url:${url.toString()}`,
      kind: "url",
      included: true,
      target: url.toString(),
      addedAt: at,
    };
  }
  let answer = row;
  updateSources(root, crs, (rows) => {
    const existing = rows.find((r) => r.ref === row.ref);
    if (existing === undefined) {
      if (rows.filter((r) => r.kind !== "upload").length >= MAX_SOURCES) {
        throw new SessionError("too_large", `A session reads at most ${MAX_SOURCES} sources.`);
      }
      return [...rows, row];
    }
    // The same name for another repository is a new choice, not the old one.
    if (existing.target !== row.target || existing.connection !== row.connection) {
      throw new SessionError("conflict", "That name is already used for another repository.");
    }
    const { read, ...rest } = existing;
    answer = {
      ...rest,
      included: true,
      ...(existing.included && read !== undefined ? { read } : {}),
    };
    return rows.map((r) => (r === existing ? answer : r));
  });
  return answer;
}

/**
 * Leave a source out, by its id: it is never read again, and what was stored from it goes,
 * so nothing it said is sent or shown, whichever source it was read through.
 */
export function excludeSource(root: string, crs: string, id: string): SourceRow {
  let found: SourceRow | undefined;
  const sources = updateSources(root, crs, (rows) =>
    rows.map((r) => {
      if (r.id !== id) return r;
      const { read: _read, ...rest } = r;
      found = { ...rest, included: false };
      return found;
    }),
  );
  if (found === undefined) {
    throw new SessionError("not_found", "That source is not in this session.");
  }
  const stored = readExcerpts(root, crs);
  const rest = keptExcerpts(stored, sources);
  if (rest.length < stored.length) writeExcerpts(root, crs, rest);
  return found;
}

/** Whether a source is still to be read: it is included, and no read of it has worked. */
export function unread(source: SourceRow): boolean {
  return source.included && source.read?.state !== "read";
}

/** What discovery reads with. */
export type DiscoverDeps = {
  /** The environment a repository's credential is read from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Who runs it: the stored actor. */
  readonly by: string;
  /** A code host that is not GitHub's own (a test's loopback host). */
  readonly server?: { readonly api: string; readonly git: string };
  readonly allowPrivateTarget?: true;
  readonly git?: GitPort;
  readonly classify?: Classify;
  /** Whether a local folder may be read (a registry manager's session). */
  readonly mayReadFolders?: boolean;
  readonly now?: () => number;
  /** A test seam: runs once a repository is cloned, before it is read. */
  readonly afterClone?: (binding: string) => void;
  /** Reads a link; tool-fetch's guarded GET by default. */
  readonly fetchLink?: typeof guardedGet;
  /** Read only these kinds of source; the others' stored excerpts are kept. */
  readonly only?: readonly SourceRow["kind"][];
  /** The credential a repository's connection names, or why this session may not use it. */
  readonly credentialOf?: (connection: string) => RepositoryCredential;
};

/**
 * How a connected repository is read: the variable that holds its token and the server the
 * connection was added for (GitHub's own when it names none), or a refusal.
 */
export type RepositoryCredential =
  | {
      readonly ok: true;
      readonly credentialRef?: ConnectionCredentialRef;
      readonly apiOrigin?: string;
    }
  | { readonly ok: false; readonly remedy: "connect-github" };

export type DiscoverResult = {
  /** Sources read, whose checked text is stored. */
  readonly read: number;
  /** Included sources with nothing stored, each with its reason. */
  readonly omitted: number;
  /** Included sources no read of which has been tried. */
  readonly untried: number;
  /** A repository whose connection this session cannot use, and what would fix it. */
  readonly remedy?: "connect-github";
  readonly sources: readonly SourceRow[];
};

const LINK_OMISSION: Readonly<Record<string, string>> = {
  "private-address": "private-address",
  "redirect-refused": "redirect-refused",
  "too-large": "too-large",
  unsupported: "unsupported",
  "invalid-url": "unsupported",
  status: "unreadable",
  failed: "unreadable",
};

function excerptRowOf(excerpt: Excerpt, ref: string): ExcerptRow {
  return {
    ref,
    kind: excerpt.kind,
    title: excerpt.title,
    origin: "source",
    state: excerpt.state === "omitted" ? "omitted" : "included",
    ...(excerpt.reason !== undefined ? { reason: excerpt.reason } : {}),
    chunks: excerpt.chunks.map((c) => ({ span: c.span, text: c.text, verdict: c.verdict })),
  };
}

/** A collected excerpt's ref in the session: the source's ref and the file inside it. */
const innerRef = (source: SourceRow, ref: string): string =>
  source.kind === "url" || source.kind === "upload" ? source.ref : `${source.ref}/${ref}`;

/** Bind a connected repository into the session's work folder, so discovery can sync it. */
async function bindInWork(
  work: string,
  source: SourceRow,
  { credentialRef, apiOrigin }: Extract<RepositoryCredential, { readonly ok: true }>,
  by: string,
  at: string,
): Promise<ConnectionBinding> {
  const name = source.binding as string;
  const read = readConnectionBindings(work);
  if (read.state === "unreadable") throw new SessionError("unavailable", read.reason);
  const rev = read.state === "present" ? read.file.rev : 0;
  const existing = read.state === "present" ? read.file.bindings[name] : undefined;
  if (
    existing !== undefined &&
    existing.connection === source.connection &&
    isDeepStrictEqual(existing.credentialRef, credentialRef) &&
    existing.apiOrigin === apiOrigin
  ) {
    return existing;
  }
  const binding: ConnectionBinding = {
    connection: source.connection as string,
    kind: "repository",
    provider: "github",
    scope: "read",
    repo: source.target,
    ...(credentialRef !== undefined ? { credentialRef } : {}),
    // The credential is lent only to the server its connection was added for.
    ...(apiOrigin !== undefined ? { apiOrigin } : {}),
    boundAt: at,
    boundBy: by,
  };
  const wrote = await writeConnectionBindings(work, { set: name, binding }, { expectedRev: rev });
  if (!wrote.ok) throw new SessionError("unavailable", wrote.reason);
  return binding;
}

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Read every included source that has not been read yet, check it, and store what may be
 * sent. What each read found goes on the source's own row, so a link that was unreachable is
 * tried again next time, one already read is not, and a source a person left out is never
 * requested. A file that belongs to another source in the tray is not opened here: that
 * source reads it, or a person left it out.
 */
export async function discoverSources(
  root: string,
  crs: string,
  deps: DiscoverDeps,
): Promise<DiscoverResult> {
  const paths = sessionPaths(root, crs);
  const sources = readSources(root, crs);
  const due = sources.filter(
    (s) => unread(s) && (deps.only === undefined || deps.only.includes(s.kind)),
  );
  const at = new Date(deps.now?.() ?? Date.now()).toISOString();
  const found = new Map<string, SourceRead>();
  const made: ExcerptRow[] = [];
  let remedy: "connect-github" | undefined;
  const leftOut = (source: SourceRow, reason: string) =>
    found.set(source.id, { state: "left-out", at, reason });
  const policyFor = (binding?: string) => ({
    ...(binding !== undefined ? { binding } : {}),
    ...(deps.classify !== undefined ? { classify: deps.classify } : {}),
  });
  /** The policy one repository or folder is read with: only what belongs to it is opened. */
  const policyOf = (source: SourceRow) => {
    const seen = { elsewhere: false };
    const excluded = (_kind: unknown, ref: string) => {
      const owner = sourceOf({ ref: innerRef(source, ref) }, sources);
      if (owner?.id === source.id) return false;
      if (owner?.included === true) seen.elsewhere = true;
      return true;
    };
    return { seen, policy: { ...policyFor(source.binding), excluded } };
  };
  const take = (source: SourceRow, collected: Collected, seen: { readonly elsewhere: boolean }) => {
    const rows = collected.excerpts.map((e) => excerptRowOf(e, innerRef(source, e.ref)));
    if (collected.included.length === 0) {
      const why = collected.omitted.find((o) => o.reason !== "excluded")?.reason;
      // Every file of it belongs to other sources that are read: there is no problem to show.
      if (why !== undefined || !seen.elsewhere) {
        leftOut(source, why ?? collected.omitted[0]?.reason ?? "unreadable");
        return;
      }
    }
    made.push(...rows);
    found.set(source.id, { state: "read", at });
  };
  for (const source of due) {
    // The same thing added twice and left out once: it is not asked for.
    if (sourceOf(source, sources)?.included !== true) {
      leftOut(source, "excluded");
      continue;
    }
    if (source.kind === "upload") continue;
    const { seen, policy } = policyOf(source);
    if (isFolder(source)) {
      if (deps.mayReadFolders !== true) {
        leftOut(source, "outside-root");
        continue;
      }
      const problem = folderProblem(root, source.target);
      if (problem !== undefined) {
        leftOut(source, problem);
        continue;
      }
      take(source, await collectRepository({ kind: "folder", root: source.target }, policy), seen);
    } else if (source.kind === "repo") {
      const credential = deps.credentialOf?.(source.connection as string) ?? { ok: true as const };
      if (!credential.ok) {
        remedy = credential.remedy;
        leftOut(source, "unreadable");
        continue;
      }
      const name = source.binding as string;
      const clone = join(paths.work, ".crewhaus", "workspaces", name);
      const binding = await bindInWork(
        paths.work,
        source,
        credential,
        deps.by,
        new Date(deps.now?.() ?? Date.now()).toISOString(),
      );
      // A clone an interrupted discovery finished is used as it is: the host is not asked again.
      const cloned = readResources(root, crs).some(
        (r) => r.kind === "clone" && r.path === clone && r.state === "finished",
      );
      let sha = cloned && binding.sync === "ok" ? binding.headSha : undefined;
      if (sha === undefined || !SHA_RE.test(sha)) {
        recordResource(root, crs, { kind: "clone", path: clone, state: "created" });
        const synced = await syncBinding(paths.work, name, {
          // A folder being read for a harness that is not made yet: no build declares anything.
          build: undefined,
          env: deps.env,
          actor: { by: deps.by, via: "system", role: "system" },
          ...(deps.server !== undefined ? { server: deps.server } : {}),
          ...(deps.allowPrivateTarget === true ? { allowPrivateTarget: true as const } : {}),
          ...(deps.git !== undefined ? { git: deps.git } : {}),
          ...(deps.now !== undefined ? { now: deps.now } : {}),
        });
        if (!synced.ok) {
          // With no credential to read it with, what is missing is the person's to give.
          if (synced.code === "credential_unavailable") remedy = "connect-github";
          leftOut(source, "unreadable");
          continue;
        }
        recordResource(root, crs, { kind: "clone", path: clone, state: "finished" });
        deps.afterClone?.(name);
        sha = synced.baseSha;
      }
      take(
        source,
        await collectRepository(
          {
            kind: "clone",
            reader: cloneReader(paths.work, name, {
              ...(deps.git !== undefined ? { git: deps.git } : {}),
              env: deps.env,
            }),
            sha,
          },
          policy,
        ),
        seen,
      );
    } else {
      const read = await (deps.fetchLink ?? guardedGet)(source.target, {
        maxBytes: LINK_MAX_BYTES,
        timeoutMs: LINK_TIMEOUT_MS,
      });
      if (!read.ok) {
        leftOut(source, LINK_OMISSION[read.code] ?? "unreadable");
        continue;
      }
      const text = read.contentType === "text/html" ? htmlText(read.text) : read.text;
      const page = await collectText(
        { kind: "document", ref: source.target, title: source.target },
        text,
        policyFor(),
      );
      if (page.entry.reason !== undefined || page.excerpt === undefined) {
        // What is kept of a page holding instructions is the notice, never its text.
        if (page.excerpt !== undefined) made.push(excerptRowOf(page.excerpt, source.ref));
        leftOut(source, page.entry.reason ?? "unreadable");
        continue;
      }
      made.push(excerptRowOf(page.excerpt, source.ref));
      found.set(source.id, { state: "read", at });
    }
  }
  const uploads = due.filter((s) => s.kind === "upload");
  if (uploads.length > 0) {
    const collected = await collectDocuments(
      { root: paths.uploads, paths: uploads.map((u) => u.target) },
      policyFor(),
    );
    for (const e of collected.excerpts) {
      const source = uploads.find((u) => u.target === e.ref);
      if (source !== undefined) made.push(excerptRowOf(e, source.ref));
    }
    for (const u of uploads) {
      const left = collected.omitted.find((o) => o.ref === u.target);
      if (left === undefined) found.set(u.id, { state: "read", at });
      else leftOut(u, left.reason ?? "unreadable");
    }
  }
  // What is stored is decided by the tray as it is now, whichever source read it.
  const tray = readSources(root, crs);
  const reread = new Set(due.map((s) => s.id));
  const before = readExcerpts(root, crs).filter((row) => {
    const owner = sourceOf(row, tray);
    return owner !== undefined && !reread.has(owner.id);
  });
  writeExcerpts(root, crs, keptExcerpts([...before, ...made], tray));
  const next = updateSources(root, crs, (rows) =>
    rows.map((r) => {
      const read = found.get(r.id);
      return read === undefined || !r.included ? r : { ...r, read };
    }),
  );
  const included = next.filter((s) => s.included);
  return {
    read: included.filter((s) => s.read?.state === "read").length,
    omitted: included.filter((s) => s.read?.state === "left-out").length,
    untried: included.filter((s) => s.read === undefined).length,
    ...(remedy !== undefined ? { remedy } : {}),
    sources: next,
  };
}

/** The omission words a session uses: discovery's, plus its own two for links. */
export const SESSION_OMISSION_REASONS: readonly string[] = Object.freeze([
  ...PROJECT_OMISSION_REASONS,
  "private-address",
  "redirect-refused",
]);
