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
import { join } from "node:path";
import { type CreationResourceKind, PROJECT_OMISSION_REASONS } from "@crewhaus/control-contract";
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
import {
  type ExcerptRow,
  SessionError,
  type SourceRow,
  readExcerpts,
  readSources,
  recordResource,
  sessionPaths,
  updateSources,
  writeExcerpts,
} from "./store";

/** The most a fetched page may hold. */
export const LINK_MAX_BYTES = 2 * 1024 * 1024;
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

/** Add a source to the tray, included. Adding one already there answers it unchanged. */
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
      ref: `repo:${add.binding}`,
      kind: "repo",
      included: true,
      connection: add.connection,
      binding: add.binding,
      target: add.target,
      ...(add.provider === "local" ? { name: "local" } : {}),
      addedAt: at,
    };
  } else if (add.kind === "path") {
    if (add.path.trim() === "" || add.path.includes("\u0000")) {
      throw new SessionError("invalid", "That is not a folder.");
    }
    row = { ref: `path:${add.path}`, kind: "path", included: true, target: add.path, addedAt: at };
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
    row = {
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
    if (existing !== undefined) {
      answer = existing;
      return rows;
    }
    return [...rows, row];
  });
  return answer;
}

/** Leave a source out: it is never sent and never read again. */
export function excludeSource(root: string, crs: string, ref: string): SourceRow {
  let found: SourceRow | undefined;
  updateSources(root, crs, (rows) =>
    rows.map((r) => {
      if (r.ref !== ref) return r;
      found = { ...r, included: false, reason: "excluded" };
      return found;
    }),
  );
  if (found === undefined)
    throw new SessionError("not_found", "That source is not in this session.");
  return found;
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
  /** Reads a link; tool-fetch's guarded GET by default. */
  readonly fetchLink?: typeof guardedGet;
  /** Read only these kinds of source; the others' stored excerpts are kept. */
  readonly only?: readonly SourceRow["kind"][];
};

export type DiscoverResult = {
  readonly included: number;
  readonly omitted: number;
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

/** The text of an HTML page: tags, scripts and styles dropped, a few entities decoded. */
export function htmlText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|p|div|li|h[1-6]|tr|section|article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n\n")
    .trim();
}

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
async function bindInWork(work: string, source: SourceRow, by: string, at: string): Promise<void> {
  const name = source.binding as string;
  const read = readConnectionBindings(work);
  if (read.state === "unreadable") throw new SessionError("unavailable", read.reason);
  const rev = read.state === "present" ? read.file.rev : 0;
  if (read.state === "present" && read.file.bindings[name] !== undefined) return;
  const binding: ConnectionBinding = {
    connection: source.connection as string,
    kind: "repository",
    provider: "github",
    scope: "read",
    repo: source.target,
    boundAt: at,
    boundBy: by,
  };
  const wrote = await writeConnectionBindings(work, { set: name, binding }, { expectedRev: rev });
  if (!wrote.ok) throw new SessionError("unavailable", wrote.reason);
}

/**
 * Read every included source, check it, and store what may be sent. Each source's outcome
 * is written back to the tray: a source left out carries its reason.
 */
export async function discoverSources(
  root: string,
  crs: string,
  deps: DiscoverDeps,
): Promise<DiscoverResult> {
  const paths = sessionPaths(root, crs);
  const sources = readSources(root, crs);
  const excerpts: ExcerptRow[] = [];
  const outcome = new Map<string, { included: boolean; reason?: string }>();
  const policyFor = (binding?: string) => ({
    ...(binding !== undefined ? { binding } : {}),
    ...(deps.classify !== undefined ? { classify: deps.classify } : {}),
  });
  const take = (source: SourceRow, collected: Collected) => {
    for (const e of collected.excerpts) excerpts.push(excerptRowOf(e, innerRef(source, e.ref)));
    const kept = collected.included.length > 0;
    const firstReason = collected.omitted[0]?.reason;
    outcome.set(
      source.ref,
      kept || firstReason === undefined
        ? { included: true }
        : { included: false, reason: firstReason },
    );
  };
  const reads = (kind: SourceRow["kind"]) => deps.only === undefined || deps.only.includes(kind);
  if (deps.only !== undefined) {
    const kept = new Set(sources.filter((s) => !reads(s.kind)).map((s) => s.ref));
    for (const row of readExcerpts(root, crs)) {
      if ([...kept].some((ref) => row.ref === ref || row.ref.startsWith(`${ref}/`)))
        excerpts.push(row);
    }
  }
  const uploads = reads("upload") ? sources.filter((s) => s.kind === "upload" && s.included) : [];
  for (const source of sources) {
    if (!source.included || !reads(source.kind)) continue;
    if (source.kind === "repo") {
      if (source.name === "local") {
        if (deps.mayReadFolders !== true) {
          outcome.set(source.ref, { included: false, reason: "outside-root" });
          continue;
        }
        take(
          source,
          await collectRepository(
            { kind: "folder", root: source.target },
            policyFor(source.binding),
          ),
        );
        continue;
      }
      const name = source.binding as string;
      const clone = join(paths.work, ".crewhaus", "workspaces", name);
      await bindInWork(
        paths.work,
        source,
        deps.by,
        new Date(deps.now?.() ?? Date.now()).toISOString(),
      );
      recordResource(root, crs, { kind: "clone", path: clone, state: "created" });
      const synced = await syncBinding(paths.work, name, {
        env: deps.env,
        actor: { by: deps.by, via: "system", role: "system" },
        ...(deps.server !== undefined ? { server: deps.server } : {}),
        ...(deps.allowPrivateTarget === true ? { allowPrivateTarget: true as const } : {}),
        ...(deps.git !== undefined ? { git: deps.git } : {}),
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      });
      if (!synced.ok) {
        outcome.set(source.ref, { included: false, reason: "unreadable" });
        continue;
      }
      recordResource(root, crs, { kind: "clone", path: clone, state: "finished" });
      take(
        source,
        await collectRepository(
          {
            kind: "clone",
            reader: cloneReader(paths.work, name, {
              ...(deps.git !== undefined ? { git: deps.git } : {}),
              env: deps.env,
            }),
            sha: synced.baseSha,
          },
          policyFor(name),
        ),
      );
    } else if (source.kind === "path") {
      if (deps.mayReadFolders !== true) {
        outcome.set(source.ref, { included: false, reason: "outside-root" });
        continue;
      }
      take(source, await collectRepository({ kind: "folder", root: source.target }, policyFor()));
    } else if (source.kind === "url") {
      const read = await (deps.fetchLink ?? guardedGet)(source.target, {
        maxBytes: LINK_MAX_BYTES,
        timeoutMs: LINK_TIMEOUT_MS,
      });
      if (!read.ok) {
        outcome.set(source.ref, {
          included: false,
          reason: LINK_OMISSION[read.code] ?? "unreadable",
        });
        continue;
      }
      const text = read.contentType === "text/html" ? htmlText(read.text) : read.text;
      const made = await collectText(
        { kind: "document", ref: source.target, title: source.target },
        text,
        policyFor(),
      );
      if (made.excerpt !== undefined) excerpts.push(excerptRowOf(made.excerpt, source.ref));
      outcome.set(
        source.ref,
        made.entry.reason === undefined
          ? { included: true }
          : { included: false, reason: made.entry.reason },
      );
    }
  }
  if (uploads.length > 0) {
    const collected = await collectDocuments(
      { root: paths.uploads, paths: uploads.map((u) => u.target) },
      policyFor(),
    );
    for (const e of collected.excerpts) {
      const source = uploads.find((u) => u.target === e.ref);
      if (source !== undefined) excerpts.push(excerptRowOf(e, source.ref));
    }
    for (const u of uploads) {
      const left = collected.omitted.find((o) => o.ref === u.target);
      outcome.set(
        u.ref,
        left === undefined ? { included: true } : { included: false, reason: left.reason },
      );
    }
  }
  writeExcerpts(root, crs, excerpts);
  const next = updateSources(root, crs, (rows) =>
    rows.map((r) => {
      const o = outcome.get(r.ref);
      if (o === undefined || !r.included) return r;
      const { reason: _r, ...rest } = r;
      return o.included
        ? { ...rest, included: true }
        : { ...rest, included: false, reason: o.reason as string };
    }),
  );
  const included = next.filter((s) => s.included).length;
  return { included, omitted: next.length - included, sources: next };
}

/** The omission words a session uses: discovery's, plus its own two for links. */
export const SESSION_OMISSION_REASONS: readonly string[] = Object.freeze([
  ...PROJECT_OMISSION_REASONS,
  "private-address",
  "redirect-refused",
]);

export type { CreationResourceKind };
