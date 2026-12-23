/**
 * Item 60 — the marketplace CLI: `crewhaus plugins {list,search,install,
 * uninstall,publish,outdated}` and `crewhaus templates {list,search,use}`.
 * These verbs were the explicitly-deferred CLI surface on top of the §42
 * `module-marketplace-client` / §40 `template-marketplace-client` (their
 * docstrings name "the CLI follow-up" as the secondary consumer); this
 * closes them, plus the publish loop and a dependency-freshness watch.
 *
 * Factored out of the entry file `index.ts` (which runs a top-level argv
 * switch and so cannot be imported by a test without executing the CLI).
 * Side-effect-free on import, mirroring `datasets.ts` / `retention.ts`:
 *   - the registry-source construction + the marketplace clients are the only
 *     I/O, and they route network through an injectable `fetch` seam so
 *     `list`/`search`/`install`/`outdated` are tested against a seeded LOCAL
 *     registry or a mocked HTTP source with no real network;
 *   - the `outdated` comparison and the report formatters are pure;
 *   - the publish loop drives `gh` behind an injected driver seam.
 *
 * REGISTRY RESOLUTION — a `--registry <ref>` flag, else
 * `CREWHAUS_PLUGIN_REGISTRY` / `CREWHAUS_TEMPLATE_REGISTRY`, else (item 10 / G89)
 * the default PUBLIC registry (`DEFAULT_MODULE_REGISTRY_URL` /
 * `DEFAULT_TEMPLATE_REGISTRY_URL` on `registry.crewhaus.ai`, wired at the
 * `crewhaus plugins`/`templates` call sites), selects the backend:
 *   - a filesystem path (or `file:<path>`) → a LOCAL source (a directory of
 *     manifest JSONs — the same on-disk shape the registries write);
 *   - an `http(s)://` URL → an HTTP source (a `{plugins:[]}` / `{templates:[]}`
 *     JSON index at `<url>` + per-name manifests at `<url>/<name>.json`).
 * {@link resolveRegistryRef} itself stays pure — it throws "no registry
 * configured" for a truly-absent ref (the datasets registry path still relies
 * on that); the default is a `?? DEFAULT_*_REGISTRY_URL` fallback the CLI
 * applies before calling in for plugins/templates.
 *
 * SIGNING — install verifies a manifest against the same publisher keys a
 * boot trusts (`~/.crewhaus/plugin-trust/*.pem`, CREWHAUS_PLUGIN_TRUST_ANCHORS)
 * plus `--trust-anchor`, before anything is written
 * ({@link resolveInstallTrustAnchors}). An unsigned or badly-signed manifest
 * is refused; with no key at all install refuses too, since nothing could be
 * verified. A manifest only a `--trust-anchor` key verifies installs, and is
 * reported not runnable, since a boot does not read that key.
 * `--allow-unsigned` accepts an UNSIGNED manifest (dev only) and the install
 * line says it is unverified; when a key is configured, a signature that is
 * there must still verify against it. With `--allow-unsigned` and no key at
 * all, no signature is checked, and the install line says UNVERIFIED.
 * Install delivers the manifest only: the plugin's index.js is placed
 * by hand. Templates carry their own `verifyingRegistry` wrapper (out of scope
 * here — install fetches the manifest verbatim).
 *
 * THE CATALOG: {@link signedTemplates} answers the templates Home and `crewhaus create
 * catalog` may offer. It asks only a registry CREWHAUS_TEMPLATE_REGISTRY names, never the
 * default one, and offers only what a trusted publisher signed.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { ModuleRegistrySource, PluginMetadata } from "@crewhaus/module-marketplace-client";
import {
  PLUGIN_TRUST_ANCHORS_ENV,
  defaultTrustAnchorDir,
  loadTrustAnchors,
} from "@crewhaus/plugin-loader";
import type { PluginRegistryEntry, TrustAnchorSource } from "@crewhaus/plugin-registry";
import type { PluginManifest } from "@crewhaus/plugin-sdk";
import type { RegistrySource, TemplateManifest } from "@crewhaus/template-registry";

/** Thrown for operational failures (no registry configured, bad ref, driver
 *  failure). The CLI routes the message through `die()`; tests assert on
 *  `.message`. */
export class MarketplaceCliError extends Error {
  override readonly name = "MarketplaceCliError";
}

// ---------------------------------------------------------------------------
// default locations
// ---------------------------------------------------------------------------

/** Where installed plugins live (mirrors §41 trustedRoots). */
export function defaultPluginsDir(): string {
  return join(homedir(), ".crewhaus", "plugins");
}

/** The plugin-registry install-record file. */
export function defaultPluginRegistryPath(): string {
  return join(homedir(), ".crewhaus", "plugin-registry.json");
}

/** Where `templates use` writes the fetched template. Defaults to the cwd
 *  (a template is scaffolded into the working directory). */
export function defaultTemplateWorkspaceDir(): string {
  return process.cwd();
}

/**
 * The publisher keys `plugins install` verifies a manifest against: the ones
 * a boot trusts (`~/.crewhaus/plugin-trust/*.pem` and
 * CREWHAUS_PLUGIN_TRUST_ANCHORS), plus `--trust-anchor` (a .pem file or a
 * directory of them, several separated like PATH). A listed key that cannot
 * be read stops the install, as it stops a boot. With no key at all nothing
 * can be verified, so install refuses unless `--allow-unsigned` says an
 * unverified manifest is acceptable.
 */
export function resolveInstallTrustAnchors(opts: {
  readonly allowUnsigned: boolean;
  readonly trustAnchorFlag?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}): ReadonlyArray<TrustAnchorSource> {
  const env = opts.env ?? process.env;
  const listed = [opts.trustAnchorFlag, env[PLUGIN_TRUST_ANCHORS_ENV]]
    .filter((v): v is string => v !== undefined && v !== "")
    .join(delimiter);
  const { anchors, problems } = loadTrustAnchors({
    env: { ...env, [PLUGIN_TRUST_ANCHORS_ENV]: listed },
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  });
  if (problems.length > 0) {
    throw new MarketplaceCliError(`plugin trust anchors: ${problems.join("; ")}`);
  }
  if (anchors.length === 0 && !opts.allowUnsigned) {
    throw new MarketplaceCliError(
      `no plugin trust anchor is configured, so no manifest can be verified. Put the publisher's Ed25519 public key (a .pem file) in ${defaultTrustAnchorDir(opts.homeDir)}, list .pem files in ${PLUGIN_TRUST_ANCHORS_ENV}, or pass --trust-anchor <pem>. --allow-unsigned installs an unverified manifest (development only).`,
    );
  }
  return anchors.map((a) => ({ kind: "pem", name: a.name, publicKeyPem: a.publicKeyPem }));
}

/**
 * `source`, answering only templates `templates use` may write: one signed by a publisher
 * this computer trusts (the keys {@link resolveInstallTrustAnchors} reads). With
 * `allowUnsigned`, one with no signature passes too; a signature that is there is still
 * checked whenever a key is configured. `unverified` says, after a fetch, that nothing was.
 */
export async function templatesToUse(
  source: RegistrySource,
  opts: {
    readonly allowUnsigned: boolean;
    readonly trustAnchors: ReadonlyArray<TrustAnchorSource>;
  },
): Promise<{ readonly source: RegistrySource; readonly unverified: () => boolean }> {
  const { requireNamed, templateKind, verifyingRegistry } = await import(
    "@crewhaus/template-registry"
  );
  const publicKeys = publicKeysOf(opts.trustAnchors);
  const verifying = verifyingRegistry({ source, trustRoot: { publicKeys } });
  let unverified = false;
  const fetched = async (name: string): Promise<TemplateManifest> => {
    if (!opts.allowUnsigned) return verifying.fetch(name);
    const manifest = await source.fetch(name);
    const signed = manifest.signature !== undefined && manifest.signature !== "";
    unverified = !signed || publicKeys.length === 0;
    if (!unverified) return verifying.fetch(name);
    requireNamed(manifest, name);
    return manifest;
  };
  return {
    source: {
      ...verifying,
      fetch: async (name) => {
        const manifest = await fetched(name);
        // What the manifest says it is, not what the listing said.
        if (templateKind(manifest) !== "spec-template") {
          throw new MarketplaceCliError(notASpecTemplate(name));
        }
        return manifest;
      },
    },
    unverified: () => unverified,
  };
}

const publicKeysOf = (anchors: ReadonlyArray<TrustAnchorSource>): string[] =>
  anchors.flatMap((anchor) => (anchor.kind === "pem" ? [anchor.publicKeyPem] : []));

/**
 * E47 — what `templates use` says when the named template is an eval asset.
 * Deliberately does NOT route to `scaffold-evals --template <name>`: that flag
 * resolves the CLI's EMBEDDED families only, so it would answer "unknown
 * --template" for the very name `templates list` just advertised.
 */
export const notASpecTemplate = (name: string): string =>
  `"${name}" is an eval-asset template, not a spec template. \`templates use\` scaffolds a crewhaus.yaml and cannot install it. Registry-hosted eval assets have no consumer verb yet: \`scaffold-evals --template\` resolves only the families embedded in this CLI (rag, summarize, extract, support, safety, classify). To use this one, fetch its graders.yaml and dataset from the registry by hand.`;

/** The template registry at `ref`: a folder of manifests, or an address. */
export async function openTemplateRegistry(
  ref: string | undefined,
  fetchImpl?: typeof fetch,
): Promise<RegistrySource> {
  const resolved = resolveRegistryRef(ref, "template");
  const { HttpRegistrySource, LocalRegistrySource } = await import("@crewhaus/template-registry");
  return resolved.kind === "http"
    ? new HttpRegistrySource({
        id: "git",
        listUrl: resolved.baseUrl,
        fetchUrl: (name: string) => `${resolved.baseUrl}/${name}.json`,
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      })
    : new LocalRegistrySource({ rootDir: resolved.dir });
}

/** A template a new harness can start from, in its publisher's signed words. */
export type SignedTemplate = {
  readonly name: string;
  readonly version: string;
  readonly description: string;
};

/** What a registry offers, and why there is none when one is named and offers nothing. */
export type TemplateOffer = {
  readonly templates: readonly SignedTemplate[];
  readonly reason: string | null;
};

const NO_TEMPLATE = {
  key: "None can be checked here: no publisher's key could be read. Check CREWHAUS_PLUGIN_TRUST_ANCHORS.",
  read: "The registry could not be read. Try again in a moment.",
  signed: "It has none signed by a publisher you trust.",
} as const;

export const TEMPLATE_REGISTRY_ENV = "CREWHAUS_TEMPLATE_REGISTRY";

const CATALOG_MAX_TEMPLATES = 50;
const CATALOG_WAIT_MS = 5_000;
const CATALOG_KEPT_MS = 10 * 60_000;
/** How long the answer of a read that did not finish is kept. */
const CATALOG_RETRY_MS = 30_000;
/** How many templates are fetched at once. */
const CATALOG_FETCHES = 8;

/**
 * The reader of the templates the catalog offers: those in the registry
 * CREWHAUS_TEMPLATE_REGISTRY names that a publisher this computer trusts signed, under the
 * names they were signed with. What is listed comes from the signed manifest; the registry's
 * own listing only says which names to ask for.
 *
 * With no registry named or no key to check with, nothing is asked and nothing is offered. A
 * registry that fails offers nothing, and one that is slow what was checked in time. One that
 * is named and offers nothing says why. The answer of a read that finished is kept for ten
 * minutes, and of one that did not for half a minute, so opening a page again asks nothing.
 *
 * First consumers: Home's `creation.catalog`, and `crewhaus create catalog`.
 */
export function signedTemplates(
  env: Readonly<Record<string, string | undefined>>,
  opts: {
    readonly fetchImpl?: typeof fetch;
    readonly homeDir?: string;
    readonly now?: () => number;
    readonly waitMs?: number;
  } = {},
): () => Promise<TemplateOffer> {
  const now = opts.now ?? Date.now;
  let kept: { readonly until: number; readonly answer: Promise<TemplateOffer> } | undefined;
  return async () => {
    const ref = env[TEMPLATE_REGISTRY_ENV];
    if (ref === undefined || ref === "") return { templates: [], reason: null };
    if (kept !== undefined && kept.until > now()) return kept.answer;
    let publicKeys: readonly string[];
    try {
      const { homeDir } = opts;
      publicKeys = publicKeysOf(
        resolveInstallTrustAnchors({
          allowUnsigned: false,
          env,
          ...(homeDir !== undefined ? { homeDir } : {}),
        }),
      );
    } catch {
      return { templates: [], reason: NO_TEMPLATE.key };
    }
    const reading = readSignedTemplates(ref, publicKeys, opts);
    const answer = reading.then(({ finished, templates }): TemplateOffer => {
      if (!finished && kept?.answer === answer) {
        kept = { until: now() + CATALOG_RETRY_MS, answer };
      }
      const none = finished ? NO_TEMPLATE.signed : NO_TEMPLATE.read;
      return { templates, reason: templates.length > 0 ? null : none };
    });
    kept = { until: now() + CATALOG_KEPT_MS, answer };
    return answer;
  };
}

/**
 * One read of the registry, over when it is done or when its time is up; `finished` says
 * which, and that it did not fail. Never rejects.
 */
async function readSignedTemplates(
  ref: string,
  publicKeys: readonly string[],
  opts: { readonly fetchImpl?: typeof fetch; readonly waitMs?: number },
): Promise<{ readonly finished: boolean; readonly templates: readonly SignedTemplate[] }> {
  const stop = new AbortController();
  const found = new Map<number, SignedTemplate>();
  const ask = opts.fetchImpl ?? fetch;
  const bounded = ((input, init) => ask(input, { ...init, signal: stop.signal })) as typeof fetch;
  const read = async (): Promise<void> => {
    const at = resolveRegistryRef(ref, "template");
    // Opening a folder that is not there would make it, and this only looks.
    if (at.kind === "local" && !existsSync(at.dir)) throw new Error("there is no such folder");
    const { TEMPLATE_NAME_RE, templateKind, verifyingRegistry } = await import(
      "@crewhaus/template-registry"
    );
    const source = await openTemplateRegistry(ref, bounded);
    const verified = verifyingRegistry({ source, trustRoot: { publicKeys } });
    const listed = await source.list();
    const names = new Set(
      listed
        .filter((t) => t?.kind !== "grader-template" && typeof t?.name === "string")
        .map((t) => t.name)
        .filter((name) => TEMPLATE_NAME_RE.test(name)),
    );
    const queue = [...names].slice(0, CATALOG_MAX_TEMPLATES).entries();
    const take = async (): Promise<void> => {
      for (const [i, name] of queue) {
        if (stop.signal.aborted) return;
        // One that cannot be fetched or checked is left out; the others are still offered.
        const manifest = await verified.fetch(name).catch(() => undefined);
        if (manifest === undefined || templateKind(manifest) !== "spec-template") continue;
        const { version, description } = manifest;
        found.set(i, { name, version: String(version), description: String(description) });
      }
    };
    await Promise.all(Array.from({ length: CATALOG_FETCHES }, take));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), opts.waitMs ?? CATALOG_WAIT_MS);
  });
  const whole = read().then(
    () => true,
    () => false,
  );
  const finished = await Promise.race([whole, timeUp]);
  clearTimeout(timer);
  const templates = [...found].sort(([a], [b]) => a - b).map(([, template]) => template);
  stop.abort();
  return { finished, templates };
}

/**
 * The notice for an install outside the directories a boot reads: `crewhaus
 * run` and compiled bundles load plugins only from `~/.crewhaus/plugins` and
 * `~/.crewhaus/plugin-registry.json`, so no spec would load it. Undefined when
 * the install is where a boot looks.
 */
export function installLocationNotice(
  pluginsDir: string,
  registryPath: string,
): string | undefined {
  const defaults = { pluginsDir: defaultPluginsDir(), registryPath: defaultPluginRegistryPath() };
  if (
    resolve(pluginsDir) === defaults.pluginsDir &&
    resolve(registryPath) === defaults.registryPath
  ) {
    return undefined;
  }
  return `this install is not where a boot looks: crewhaus run and compiled bundles load plugins only from ${defaults.pluginsDir} and ${defaults.registryPath}, so no spec will load it from here.`;
}

// ---------------------------------------------------------------------------
// registry ref resolution
// ---------------------------------------------------------------------------

export type RegistryRefKind =
  | { readonly kind: "local"; readonly dir: string }
  | { readonly kind: "http"; readonly baseUrl: string };

/**
 * Resolve a registry ref string into a backend descriptor. `http(s)://…` →
 * HTTP; anything else is a filesystem path (a leading `file:` is stripped).
 * `undefined` (nothing configured) throws so a read verb fails loudly instead
 * of silently hitting nothing.
 */
export function resolveRegistryRef(ref: string | undefined, kindLabel: string): RegistryRefKind {
  if (ref === undefined || ref === "") {
    throw new MarketplaceCliError(
      `no ${kindLabel} registry configured — pass --registry <dir|url> or set the CREWHAUS_${kindLabel.toUpperCase()}_REGISTRY env var (a directory of manifest JSONs, or an http(s):// index URL)`,
    );
  }
  if (/^https?:\/\//.test(ref)) return { kind: "http", baseUrl: ref.replace(/\/$/, "") };
  const path = ref.startsWith("file:") ? ref.slice("file:".length) : ref;
  return { kind: "local", dir: isAbsolute(path) ? path : resolve(process.cwd(), path) };
}

// ---------------------------------------------------------------------------
// HTTP-backed ModuleRegistrySource (plugins)
// ---------------------------------------------------------------------------

/**
 * A `ModuleRegistrySource` over an HTTP JSON index. The catalog is
 * `GET <baseUrl>` returning `{ plugins: PluginMetadata[] }`; a manifest is
 * `GET <baseUrl>/<name>.json` (optionally `<name>@<version>.json`). `fetch`
 * is injected so tests drive it without a network.
 */
export function createHttpModuleRegistrySource(opts: {
  readonly id: string;
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
}): ModuleRegistrySource {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl.replace(/\/$/, "");
  return {
    id: opts.id,
    async listPlugins(): Promise<ReadonlyArray<PluginMetadata>> {
      const res = await fetchImpl(base);
      if (!res.ok) {
        throw new MarketplaceCliError(
          `plugin registry list ${res.status}: ${(await res.text()).slice(0, 256)}`,
        );
      }
      const data = (await res.json()) as { plugins?: ReadonlyArray<PluginMetadata> };
      if (!Array.isArray(data?.plugins)) {
        throw new MarketplaceCliError("plugin registry list payload missing plugins[]");
      }
      return data.plugins;
    },
    async getManifest(name: string, version?: string): Promise<PluginManifest> {
      const suffix = version !== undefined ? `${name}@${version}` : name;
      const res = await fetchImpl(`${base}/${suffix}.json`);
      if (!res.ok) {
        throw new MarketplaceCliError(
          `plugin registry fetch "${suffix}" ${res.status}: ${(await res.text()).slice(0, 256)}`,
        );
      }
      return (await res.json()) as PluginManifest;
    },
  };
}

/**
 * A LOCAL `ModuleRegistrySource` over a directory of plugin manifest JSONs
 * (`<name>.json`). Mirrors template-registry's `LocalRegistrySource`; used
 * for `--registry <dir>` and by tests. Reads go through injected fs seams so
 * this stays unit-testable.
 */
export function createLocalModuleRegistrySource(opts: {
  readonly dir: string;
  readonly readdirImpl: (dir: string) => ReadonlyArray<string>;
  readonly readFileImpl: (path: string) => string;
  readonly existsImpl: (path: string) => boolean;
}): ModuleRegistrySource {
  const manifestPath = (name: string, version?: string): string =>
    join(opts.dir, `${version !== undefined ? `${name}@${version}` : name}.json`);
  return {
    id: `local:${opts.dir}`,
    async listPlugins(): Promise<ReadonlyArray<PluginMetadata>> {
      if (!opts.existsImpl(opts.dir)) return [];
      const out: PluginMetadata[] = [];
      for (const f of opts.readdirImpl(opts.dir)) {
        if (!f.endsWith(".json") || f.includes("@")) continue;
        try {
          const m = JSON.parse(opts.readFileImpl(join(opts.dir, f))) as PluginManifest;
          out.push(toMetadata(m));
        } catch {
          // skip malformed
        }
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    async getManifest(name: string, version?: string): Promise<PluginManifest> {
      const versioned = manifestPath(name, version);
      const path =
        version !== undefined && opts.existsImpl(versioned) ? versioned : manifestPath(name);
      if (!opts.existsImpl(path)) {
        throw new MarketplaceCliError(`plugin "${name}" not found in ${opts.dir}`);
      }
      return JSON.parse(opts.readFileImpl(path)) as PluginManifest;
    },
  };
}

/** Project a full manifest down to the search metadata shape. */
export function toMetadata(m: PluginManifest): PluginMetadata {
  const rec = m as unknown as Record<string, unknown>;
  return {
    name: m.name,
    version: m.version,
    ...(typeof rec["description"] === "string" ? { description: rec["description"] } : {}),
    ...(typeof rec["author"] === "string" ? { author: rec["author"] } : {}),
    ...(typeof rec["homepage"] === "string" ? { homepage: rec["homepage"] } : {}),
    ...(typeof rec["license"] === "string" ? { license: rec["license"] } : {}),
  };
}

// ---------------------------------------------------------------------------
// outdated (dependency-freshness watch)
// ---------------------------------------------------------------------------

/** Compare two `major.minor.patch` cores; pre-release/build ignored (matches
 *  module-marketplace-client's own `compareSemver`). */
export function compareSemverCore(a: string, b: string): number {
  const core = (v: string): number[] =>
    (v.split("-")[0] ?? "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const aN = core(a);
  const bN = core(b);
  for (let i = 0; i < 3; i++) {
    const ai = aN[i] ?? 0;
    const bi = bN[i] ?? 0;
    if (ai !== bi) return ai - bi;
  }
  return 0;
}

export type OutdatedRow = {
  readonly name: string;
  readonly installed: string;
  readonly latest?: string;
  /** "outdated" | "current" | "unknown" (not in the remote registry). */
  readonly status: "outdated" | "current" | "unknown";
};

/**
 * Compute the freshness report: for each installed plugin, its installed
 * version vs the remote latest. `unknown` when the plugin is not in the
 * remote catalog (a private/local install). Pure over the two lists.
 */
export function computeOutdated(
  installed: ReadonlyArray<{ readonly name: string; readonly version: string }>,
  remote: ReadonlyArray<PluginMetadata>,
): OutdatedRow[] {
  const latestByName = new Map<string, string>();
  for (const p of remote) {
    const prev = latestByName.get(p.name);
    if (prev === undefined || compareSemverCore(p.version, prev) > 0) {
      latestByName.set(p.name, p.version);
    }
  }
  const rows: OutdatedRow[] = [];
  for (const inst of installed) {
    const latest = latestByName.get(inst.name);
    if (latest === undefined) {
      rows.push({ name: inst.name, installed: inst.version, status: "unknown" });
      continue;
    }
    const status = compareSemverCore(latest, inst.version) > 0 ? "outdated" : "current";
    rows.push({ name: inst.name, installed: inst.version, latest, status });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/** The installed (name, version) pairs from plugin-registry entries. */
export function installedVersions(
  entries: ReadonlyArray<PluginRegistryEntry>,
): Array<{ name: string; version: string }> {
  return entries.map((e) => ({
    name: e.manifest.name,
    version: e.pinnedVersion ?? e.manifest.version,
  }));
}

// ---------------------------------------------------------------------------
// formatters (pure)
// ---------------------------------------------------------------------------

export function formatPluginList(rows: ReadonlyArray<PluginMetadata>): ReadonlyArray<string> {
  if (rows.length === 0) return ["no plugins in the registry"];
  return rows.map(
    (p) =>
      `${p.name}@${p.version}${p.author !== undefined ? ` — ${p.author}` : ""}${
        p.description !== undefined ? `\n    ${p.description}` : ""
      }`,
  );
}

export function formatOutdated(rows: ReadonlyArray<OutdatedRow>): ReadonlyArray<string> {
  if (rows.length === 0) return ["no plugins installed"];
  const lines: string[] = [];
  let outdated = 0;
  for (const r of rows) {
    if (r.status === "outdated") {
      outdated += 1;
      lines.push(`⤴ ${r.name}: ${r.installed} → ${r.latest} (update available)`);
    } else if (r.status === "current") {
      lines.push(`✓ ${r.name}: ${r.installed} (current)`);
    } else {
      lines.push(`? ${r.name}: ${r.installed} (not in the configured registry)`);
    }
  }
  lines.push("");
  lines.push(
    outdated === 0
      ? "summary: all installed plugins current"
      : `summary: ${outdated} update(s) available`,
  );
  return lines;
}

// ---------------------------------------------------------------------------
// publish loop (drives the PublishDraft through a gh PR)
// ---------------------------------------------------------------------------

/** The minimal PublishDraft fields the publish loop needs (structurally
 *  satisfied by BOTH marketplace clients' PublishDraft shapes). */
export type PublishDraftLike = {
  readonly prTitle: string;
  readonly prBody: string;
  /** repo-relative path the manifest is written to on the branch. */
  readonly manifestRelPath: string;
  /** the manifest bytes to write. */
  readonly manifestContents: string;
  readonly name: string;
  readonly version: string;
};

/** The write-and-open plan the driver executes for a publish. */
export type PublishPrPlan = {
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly files: Readonly<Record<string, string>>;
  readonly commitMessage: string;
};

/** Assemble the publish PR plan from a draft. Pure. */
export function buildPublishPrPlan(draft: PublishDraftLike, now: Date): PublishPrPlan {
  const slug = draft.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const branch = `publish/${slug || "plugin"}-${draft.version}-${stamp}`;
  return {
    branch,
    title: draft.prTitle,
    body: draft.prBody,
    files: { [draft.manifestRelPath]: draft.manifestContents },
    commitMessage: `publish(${draft.name}): ${draft.version}`,
  };
}

/** Driver seam: execute a `PublishPrPlan` (branch → write → commit → push →
 *  `gh pr create`). CLI wires git/gh; tests inject a stub. NEVER auto-merges. */
export type PublishPrDriver = (plan: PublishPrPlan) => Promise<{
  readonly prNumber?: number;
  readonly url: string;
  readonly branch: string;
}>;
