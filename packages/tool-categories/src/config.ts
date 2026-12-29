/**
 * How a spec's `tool_config` reaches the tools that read it — the one rule
 * every emitter renders, `crewhaus run` and `crewhaus eval` call, and a model
 * pool candidate's per-call lookup follows.
 *
 * A configurable package has ONE boot registrar (`registerHttpConfig`), and a
 * spec may write that package's block three ways: under the package's
 * documented key (`tool_config.http`), under a tool's own key
 * (`tool_config.httpRequest`), or under its registered name
 * (`tool_config.HttpRequest`, the spelling permission rules use). All three
 * reach the same registrar. Two DIFFERENT blocks for one registrar are an
 * error that names both keys — the registrar holds one process-wide setting,
 * so one of them would be silently dropped.
 *
 * A string value written as `$UPPER_SNAKE` is read from the environment when
 * the bundle starts, never compiled in, the way `mcp_servers` env values
 * work. A value read that way is never repeated in an error. A daemon shape's
 * bundle (channel, managed, crew) checks each variable its blocks read just
 * before the registration that reads it, and an unset one stops the boot there
 * with exit 2 and one line naming it ({@link renderToolConfigEnvGate}). A crew
 * does this role by role: each role checks its variables before its own
 * registrations.
 *
 * Pure functions over data, except {@link applyToolConfig}, which calls the
 * registrar it is handed. Nothing here imports a tool package.
 */
import {
  BUILTIN_TOOLS,
  type BuiltinToolEntry,
  type ChainBootConfig,
  TOOL_BOOT_REGISTRARS,
} from "./builtins";
import { distance } from "./distance";
import { BuiltinToolError } from "./error";

/** One list of tools a bundle registers together, with the config that list carries. */
export type ToolSite = {
  readonly tools: ReadonlyArray<string>;
  readonly toolConfigs?: Readonly<Record<string, unknown>>;
  /** Where the site's block sits in the spec, for messages. Defaults to `tool_config`. */
  readonly path?: string;
};

/** One boot registration: call `initSymbol(config)` from `package`. */
export type ToolConfigInit = {
  /** The spec key the block was written under (`http`, `httpRequest`), `chains`, or `repositories`. */
  readonly key: string;
  readonly package: string;
  readonly initSymbol: string;
  readonly config: unknown;
  /**
   * Where the block sits in the spec: `tool_config.http`,
   * `steps[1].tool_config.fetch`; empty for the chain and repository blocks,
   * whose paths start at the top of the spec.
   */
  readonly where: string;
  /**
   * The config is handed over exactly as written: a string that is `$NAME` is
   * that text, never a variable's value. Set for the `repositories` block,
   * whose `intent` is prose.
   */
  readonly literal?: true;
};

/** A problem with one key: where it is and what to do about it. */
export type ToolConfigNotice = { readonly path: string; readonly message: string };

// ---------------------------------------------------------------------------
// keys
// ---------------------------------------------------------------------------

function entryOf(key: string): BuiltinToolEntry | undefined {
  return Object.hasOwn(BUILTIN_TOOLS, key) ? BUILTIN_TOOLS[key] : undefined;
}

/** The builtin a key or registered name names, compared without case. */
function builtinFor(keyOrName: string): { key: string; entry: BuiltinToolEntry } | undefined {
  const lower = keyOrName.toLowerCase();
  for (const [key, entry] of Object.entries(BUILTIN_TOOLS)) {
    if (key.toLowerCase() === lower || entry.name.toLowerCase() === lower) return { key, entry };
  }
  return undefined;
}

/** The tool_config registrar whose package-level keys include `key`, compared without case. */
function registrarForFamilyKey(key: string): string | undefined {
  const lower = key.toLowerCase();
  for (const [symbol, reg] of Object.entries(TOOL_BOOT_REGISTRARS)) {
    if (reg.source !== "tool_config") continue;
    if ((reg.keys ?? []).some((k) => k.toLowerCase() === lower)) return symbol;
  }
  return undefined;
}

/** The `tool_config` key that names the code host's token variable, lower-cased. */
const CODEHOST_KEY = "codehost";

function documentedKey(initSymbol: string): string {
  return TOOL_BOOT_REGISTRARS[initSymbol]?.keys?.[0] ?? initSymbol;
}

function labelOf(initSymbol: string): string {
  return TOOL_BOOT_REGISTRARS[initSymbol]?.label ?? initSymbol;
}

/**
 * The keys that reach `initSymbol` at a site whose tools are `tools`: the
 * registrar's package-level keys, and the own key and registered name of each
 * listed tool that names it. Lower-cased, because every comparison is.
 */
function acceptedKeys(initSymbol: string, tools: ReadonlyArray<string>): Set<string> {
  const keys = new Set((TOOL_BOOT_REGISTRARS[initSymbol]?.keys ?? []).map((k) => k.toLowerCase()));
  for (const key of tools) {
    const entry = entryOf(key);
    if (entry?.initSymbol !== initSymbol) continue;
    keys.add(key.toLowerCase());
    keys.add(entry.name.toLowerCase());
  }
  return keys;
}

/**
 * Every key, lower-cased, whose `tool_config` block can reach `initSymbol` at
 * boot: the registrar's package keys and the own key and registered name of
 * every tool that names it. The spec layer guards the code-execution block by
 * this set, so a spelling the boot rule accepts cannot slip past the guard.
 */
export function toolConfigKeysReaching(initSymbol: string): ReadonlySet<string> {
  return acceptedKeys(initSymbol, Object.keys(BUILTIN_TOOLS));
}

/** JSON with object keys sorted, so two equal blocks compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sitePath(site: ToolSite): string {
  return site.path ?? "tool_config";
}

// ---------------------------------------------------------------------------
// the boot rule
// ---------------------------------------------------------------------------

export type ToolConfigCheck = {
  /** One registration per registrar, in the order the tools name them. */
  readonly inits: ReadonlyArray<ToolConfigInit>;
  /** Two different blocks for one registrar. Each is a compile error. */
  readonly conflicts: ReadonlyArray<ToolConfigNotice>;
  /** Keys no listed tool reads. Each is a compile warning. */
  readonly unused: ReadonlyArray<ToolConfigNotice>;
};

/**
 * Apply the boot rule to every site of a bundle.
 *
 * Sites share one process, so a registrar configured by two sites must get
 * the same block from both; a different block is a conflict naming both.
 */
export function checkToolConfigs(sites: ReadonlyArray<ToolSite>): ToolConfigCheck {
  const inits: ToolConfigInit[] = [];
  const conflicts: ToolConfigNotice[] = [];
  const unused: ToolConfigNotice[] = [];
  const planned = new Map<string, { init: ToolConfigInit; canon: string }>();

  for (const site of sites) {
    const base = sitePath(site);
    const entries = Object.entries(site.toolConfigs ?? {}).filter(([, v]) => v !== undefined);
    const symbols: string[] = [];
    for (const key of site.tools) {
      const symbol = entryOf(key)?.initSymbol;
      if (symbol !== undefined && !symbols.includes(symbol)) symbols.push(symbol);
    }
    const consumed = new Set<string>();
    for (const symbol of symbols) {
      const accepted = acceptedKeys(symbol, site.tools);
      const matches = entries.filter(([k]) => accepted.has(k.toLowerCase()));
      for (const [k] of matches) consumed.add(k);
      const first = matches[0];
      if (first === undefined) continue;
      const canon = canonical(first[1]);
      const other = matches.find(([, v]) => canonical(v) !== canon);
      if (other !== undefined) {
        conflicts.push({
          path: `${base}.${other[0]}`,
          message: `${base}.${first[0]} and ${base}.${other[0]} both configure ${labelOf(symbol)}, and they differ. Keep one block, under ${base}.${documentedKey(symbol)}.`,
        });
        continue;
      }
      const init: ToolConfigInit = {
        key: first[0],
        package: TOOL_BOOT_REGISTRARS[symbol]?.package ?? "",
        initSymbol: symbol,
        config: first[1],
        where: `${base}.${first[0]}`,
      };
      const earlier = planned.get(symbol);
      if (earlier === undefined) {
        planned.set(symbol, { init, canon });
        inits.push(init);
      } else if (earlier.canon !== canon) {
        conflicts.push({
          path: init.where,
          message: `${earlier.init.where} and ${init.where} both configure ${labelOf(symbol)}, and they differ. A tool_config block applies to the whole process, so write the same block in both places, or keep it in one.`,
        });
      }
    }
    // The workspace tools take the code host's token variable from this block.
    const readsCodehost = site.tools.some((key) => entryOf(key)?.repositorySymbol !== undefined);
    for (const [key, value] of entries) {
      if (consumed.has(key)) continue;
      if (readsCodehost && key.toLowerCase() === CODEHOST_KEY) continue;
      unused.push({ path: `${base}.${key}`, message: unusedMessage(key, site, value) });
    }
  }
  return { inits, conflicts, unused };
}

/**
 * Why a key is ignored and what to write instead. The path is not repeated:
 * every caller prints it in front of the message.
 */
function unusedMessage(key: string, site: ToolSite, value?: unknown): string {
  const tools = site.tools;
  const named = builtinFor(key);
  if (named !== undefined) {
    const symbol = named.entry.initSymbol;
    if (tools.includes(named.key)) {
      return `ignored, because ${named.key} takes no tool_config. Remove the block.`;
    }
    const sibling =
      symbol !== undefined ? tools.find((t) => entryOf(t)?.initSymbol === symbol) : undefined;
    if (sibling !== undefined && symbol !== undefined) {
      return `ignored, because ${named.key} is not in tools. To configure ${labelOf(symbol)} you use, write the block under ${sitePath(site)}.${documentedKey(symbol)}.`;
    }
    return `ignored, because ${named.key} is not in tools. Add ${named.key} to tools, or remove the block.`;
  }
  const family = registrarForFamilyKey(key);
  if (family !== undefined) {
    return `ignored, because no tool in tools reads it: it configures ${labelOf(family)}. Add one of them to tools, or remove the block.`;
  }
  const near = nearestConsumableKey(key, site);
  if (near !== undefined) {
    return `ignored, because no builtin reads this key. Did you mean ${sitePath(site)}.${near}?`;
  }
  if (key.toLowerCase() === "mcp" || key.startsWith("mcp__")) {
    const ignored =
      "ignored, because MCP tools do not read tool_config: an MCP server's tools take their settings from the server.";
    const moves = mcpToolFlagMoves(key, value);
    if (moves.length === 0) return `${ignored} Remove the block.`;
    return `${ignored} To mark those tools, move the flags to the server's tool_flags (${moves.join("; ")}), then remove the block.`;
  }
  const readable = consumableKeys(site);
  if (readable.length === 0) {
    return `ignored, because no builtin is called ${key}, and no tool in tools takes a tool_config block. Remove the block.`;
  }
  return `ignored, because no builtin is called ${key}. The tools here read ${readable.join(", ")}: write the block under one of those, or remove it.`;
}

/** The trust flags `mcp_servers.<server>.tool_flags` accepts: it only tightens. */
const MCP_TOOL_FLAG_KEYS = ["destructive", "requireJustification"] as const;

/** `{ destructive: true }` for the flags in `value` that tool_flags accepts. */
function mcpToolFlagsIn(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const set = MCP_TOOL_FLAG_KEYS.filter((k) => (value as Record<string, unknown>)[k] === true);
  return set.length === 0 ? undefined : `{ ${set.map((k) => `${k}: true`).join(", ")} }`;
}

/**
 * Where each MCP trust flag written under `tool_config` belongs: a spec that
 * marked `tool_config.mcp.<server>.<tool>` destructive meant
 * `mcp_servers.<server>.tool_flags.per_tool.<tool>`, which 0.7.1 reads.
 * Deleting the block, as the plain advice says, would lose that intent.
 */
function mcpToolFlagMoves(key: string, value: unknown): ReadonlyArray<string> {
  const moves: string[] = [];
  const perTool = (server: string, tool: string, flags: unknown) => {
    const set = mcpToolFlagsIn(flags);
    if (set !== undefined) moves.push(`mcp_servers.${server}.tool_flags.per_tool.${tool}: ${set}`);
  };
  if (key.startsWith("mcp__")) {
    const rest = key.slice("mcp__".length);
    const at = rest.indexOf("__");
    if (at > 0 && at + 2 < rest.length) perTool(rest.slice(0, at), rest.slice(at + 2), value);
    return moves;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return moves;
  for (const [server, tools] of Object.entries(value as Record<string, unknown>)) {
    const defaults = mcpToolFlagsIn(tools);
    if (defaults !== undefined)
      moves.push(`mcp_servers.${server}.tool_flags.defaults: ${defaults}`);
    if (typeof tools !== "object" || tools === null || Array.isArray(tools)) continue;
    for (const [tool, flags] of Object.entries(tools as Record<string, unknown>)) {
      if (!(MCP_TOOL_FLAG_KEYS as ReadonlyArray<string>).includes(tool))
        perTool(server, tool, flags);
    }
  }
  return moves;
}

/** The documented key of each registrar this site's tools name, sorted. */
function consumableKeys(site: ToolSite): ReadonlyArray<string> {
  const keys = new Set<string>();
  for (const tool of site.tools) {
    const symbol = entryOf(tool)?.initSymbol;
    if (symbol !== undefined) keys.add(documentedKey(symbol));
  }
  return [...keys].sort();
}

/**
 * The key closest to a misspelled one among those this site would read: the
 * own key of each listed tool that takes a block, and its package's keys.
 */
function nearestConsumableKey(key: string, site: ToolSite): string | undefined {
  const candidates = new Set<string>();
  for (const tool of site.tools) {
    const symbol = entryOf(tool)?.initSymbol;
    if (symbol === undefined) continue;
    candidates.add(tool);
    for (const k of TOOL_BOOT_REGISTRARS[symbol]?.keys ?? []) candidates.add(k);
  }
  let best: { key: string; d: number } | undefined;
  for (const candidate of [...candidates].sort()) {
    const d = distance(key, candidate);
    if (d > 2 || d >= key.length) continue;
    if (best === undefined || d < best.d) best = { key: candidate, d };
  }
  return best?.key;
}

/**
 * The registrations a bundle makes at boot. Throws `BuiltinToolError` when
 * two blocks for one registrar differ — the compiler reports the same text
 * with the spec path before it gets here.
 */
export function planToolConfigInits(sites: ReadonlyArray<ToolSite>): ReadonlyArray<ToolConfigInit> {
  const check = checkToolConfigs(sites);
  if (check.conflicts.length > 0) {
    throw new BuiltinToolError(check.conflicts.map((c) => c.message).join("\n"));
  }
  return check.inits;
}

/**
 * A model pool candidate's block is looked up per call (see
 * {@link toolConfigBlockFor}), so a candidate conflicts only when one tool's
 * own key, registered name and package key disagree. A key that names a
 * builtin or a package no listed tool reads is unused; any other key may be
 * meant for an MCP or plugin tool, which reads its block per call too.
 */
export function checkCandidateToolConfigs(
  tools: ReadonlyArray<string>,
  toolConfigs: Readonly<Record<string, unknown>>,
  path: string,
): {
  readonly conflicts: ReadonlyArray<ToolConfigNotice>;
  readonly unused: ReadonlyArray<ToolConfigNotice>;
  /** A cap set for one tool of a registration that other listed tools share: see {@link BootRegistrar.capKeys}. */
  readonly partialCaps: ReadonlyArray<ToolConfigNotice>;
} {
  const conflicts: ToolConfigNotice[] = [];
  const unused: ToolConfigNotice[] = [];
  const entries = Object.entries(toolConfigs).filter(([, v]) => v !== undefined);
  const consumed = new Set<string>();
  for (const key of tools) {
    const entry = entryOf(key);
    if (entry === undefined) continue;
    const accepted = new Set([key.toLowerCase(), entry.name.toLowerCase()]);
    if (entry.initSymbol !== undefined) {
      for (const k of TOOL_BOOT_REGISTRARS[entry.initSymbol]?.keys ?? []) {
        accepted.add(k.toLowerCase());
      }
    }
    const matches = entries.filter(([k]) => accepted.has(k.toLowerCase()));
    for (const [k] of matches) consumed.add(k);
    const first = matches[0];
    if (first === undefined) continue;
    const other = matches.find(([, v]) => canonical(v) !== canonical(first[1]));
    if (other === undefined) continue;
    const notice = {
      path: `${path}.${other[0]}`,
      message: `${path}.${first[0]} and ${path}.${other[0]} both configure ${key}, and they differ. Keep one block.`,
    };
    if (!conflicts.some((c) => c.path === notice.path)) conflicts.push(notice);
  }
  for (const [key] of entries) {
    if (consumed.has(key)) continue;
    if (builtinFor(key) === undefined && registrarForFamilyKey(key) === undefined) continue;
    unused.push({
      path: `${path}.${key}`,
      message: unusedMessage(key, { tools, path }),
    });
  }
  return { conflicts, unused, partialCaps: partialCandidateCaps(tools, entries, path) };
}

/**
 * A candidate's block reaches one tool per call (see
 * {@link toolConfigBlockFor}). A cap under one tool's own key therefore
 * leaves the registration's other listed tools uncapped for that candidate,
 * though at boot the same block caps them all. One notice per such key.
 */
function partialCandidateCaps(
  tools: ReadonlyArray<string>,
  entries: ReadonlyArray<readonly [string, unknown]>,
  path: string,
): ToolConfigNotice[] {
  const out: ToolConfigNotice[] = [];
  const listedBySymbol = new Map<string, Array<{ key: string; entry: BuiltinToolEntry }>>();
  for (const key of new Set(tools)) {
    const entry = entryOf(key);
    if (entry?.initSymbol === undefined) continue;
    listedBySymbol.set(entry.initSymbol, [
      ...(listedBySymbol.get(entry.initSymbol) ?? []),
      { key, entry },
    ]);
  }
  for (const [symbol, listed] of listedBySymbol) {
    const reg = TOOL_BOOT_REGISTRARS[symbol];
    const caps = (reg?.capKeys ?? []).map((k) => k.toLowerCase());
    if (caps.length === 0) continue;
    const setsCap = (block: unknown): boolean =>
      typeof block === "object" &&
      block !== null &&
      Object.keys(block).some((k) => caps.includes(k.toLowerCase()));
    const familyKeys = (reg?.keys ?? []).map((k) => k.toLowerCase());
    // A cap under the registration's own key reaches every tool of it.
    if (entries.some(([k, v]) => familyKeys.includes(k.toLowerCase()) && setsCap(v))) continue;
    const ownBlock = (t: { key: string; entry: BuiltinToolEntry }) => {
      const own = new Set([t.key.toLowerCase(), t.entry.name.toLowerCase()]);
      return entries.find(([k]) => own.has(k.toLowerCase()));
    };
    const capped = listed.filter((t) => setsCap(ownBlock(t)?.[1]));
    const uncapped = listed.filter((t) => !capped.includes(t));
    if (capped.length === 0 || uncapped.length === 0) continue;
    const others = uncapped.map((t) => t.entry.name).join(", ");
    for (const t of capped) {
      const key = ownBlock(t)?.[0] ?? t.key;
      out.push({
        path: `${path}.${key}`,
        message: `caps ${t.entry.name} only: a model pool candidate's block applies to the tool it is written under, so ${others} keep${uncapped.length === 1 ? "s" : ""} the boot cap for this candidate. To cap all of them, write it under ${path}.${documentedKey(symbol)}.`,
      });
    }
  }
  return out;
}

/**
 * The block ONE call of `toolName` runs under, from a model pool candidate's
 * `tool_config`: the tool's own entry (its registered name or its spec key,
 * without regard to case), else its package's documented key. `undefined`
 * when the candidate declares nothing for the tool, so it keeps its boot
 * registration.
 */
export function toolConfigBlockFor(
  toolConfigs: Readonly<Record<string, unknown>> | undefined,
  toolName: string,
): unknown {
  if (toolConfigs === undefined) return undefined;
  // Own keys only: a tool may be named after an Object.prototype member
  // (`toString`), and a spec's block is a plain object that inherits it.
  if (Object.hasOwn(toolConfigs, toolName) && toolConfigs[toolName] !== undefined) {
    return toolConfigs[toolName];
  }
  const builtin = builtinFor(toolName);
  const own = new Set([toolName.toLowerCase()]);
  if (builtin !== undefined) {
    own.add(builtin.key.toLowerCase());
    own.add(builtin.entry.name.toLowerCase());
  }
  for (const [key, value] of Object.entries(toolConfigs)) {
    if (value !== undefined && own.has(key.toLowerCase())) return value;
  }
  const symbol = builtin?.entry.initSymbol;
  if (symbol === undefined) return undefined;
  for (const family of TOOL_BOOT_REGISTRARS[symbol]?.keys ?? []) {
    for (const [key, value] of Object.entries(toolConfigs)) {
      if (value !== undefined && key.toLowerCase() === family.toLowerCase()) return value;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// $VAR references
// ---------------------------------------------------------------------------

/** A whole string value `$UPPER_SNAKE` — the same grammar `mcp_servers` accepts. */
const ENV_REF_RE = /^\$([A-Z_][A-Z0-9_]*)$/;

/**
 * Keys whose value is a credential; a `$` value there must be a valid
 * reference. The credential word must stand as a word — after a separator
 * (`api_key`, `slack-token`), at a camelCase boundary (`accessToken`), on its
 * own, or in one of the usual run-together compounds (`apikey`) — so a key
 * that merely ends in the letters (`monkey`) is not read as a credential.
 * `isCredentialShapedName` in @crewhaus/tool-safety flags a superset, and its
 * guard sweeps this copy.
 */
const CREDENTIAL_KEY_RE =
  /(?:^|[_.-]|api|access|auth|bearer|client|private|refresh|session)(?:key|token|secret|password)$/i;
const CREDENTIAL_KEY_CAMEL_RE = /[a-z0-9](?:Key|Token|Secret|Password)$/;

function isCredentialConfigKey(key: string): boolean {
  return CREDENTIAL_KEY_RE.test(key) || CREDENTIAL_KEY_CAMEL_RE.test(key);
}

function envRefName(value: string): string | undefined {
  return value.match(ENV_REF_RE)?.[1];
}

function pathJoin(base: string, key: string | number): string {
  if (typeof key === "number") return `${base}[${key}]`;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return `${base}[${JSON.stringify(key)}]`;
  return base === "" ? key : `${base}.${key}`;
}

/** Every `$VAR` reference in a block, with where it sits. */
export function toolConfigEnvRefs(
  value: unknown,
  where: string,
): ReadonlyArray<{ readonly path: string; readonly name: string }> {
  const out: Array<{ path: string; name: string }> = [];
  const visit = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      const name = envRefName(node);
      if (name !== undefined) out.push({ path, name });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, pathJoin(path, i)));
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        visit(v, pathJoin(path, k));
      }
    }
  };
  visit(value, where);
  return out;
}

/**
 * A `$` and one word, braced or not: `$slack_token`, `${API_KEY}`, `$1KEY`.
 * Only a value of this form reads as a reference; `$2b$10$…` (a bcrypt hash)
 * or `$ecret!` does not, and ships as the literal it is.
 */
const REF_LOOKALIKE_RE = /^\$(?:\{[^}]*\}|[A-Za-z0-9_]+)$/;

/**
 * A credential-shaped key (`api_key`, `token`) whose value looks like an
 * environment reference but is not a valid one is almost always a typo —
 * `$slack_token`, `${API_KEY}` — that would ship as a literal string. One
 * notice per value. The message does not repeat the path: every caller prints
 * it in front.
 */
export function malformedToolConfigRefs(
  value: unknown,
  where: string,
): ReadonlyArray<ToolConfigNotice> {
  const out: ToolConfigNotice[] = [];
  const visit = (node: unknown, path: string, key: string | undefined): void => {
    if (typeof node === "string") {
      if (
        key !== undefined &&
        isCredentialConfigKey(key) &&
        REF_LOOKALIKE_RE.test(node) &&
        envRefName(node) === undefined
      ) {
        out.push({
          path,
          message:
            "looks like an environment reference, but is not one. Write $UPPER_SNAKE_CASE, for example $API_KEY — no lowercase, no leading digit, no braces. If it is the value itself, set it in an environment variable and write that variable's name here.",
        });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, pathJoin(path, i), key));
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        visit(v, pathJoin(path, k), k);
      }
    }
  };
  visit(value, where, undefined);
  return out;
}

/**
 * What a registrar would refuse in its block at boot, found at compile time:
 * the checks its row in `TOOL_BOOT_REGISTRARS` declares. A `$VAR` value is
 * skipped — it is read, and checked, when the harness starts. Each notice's
 * path is where the problem sits and its message what to write instead.
 */
export function toolConfigProblems(init: ToolConfigInit): ReadonlyArray<ToolConfigNotice> {
  const checks = TOOL_BOOT_REGISTRARS[init.initSymbol]?.checks;
  const block = init.config;
  if (checks === undefined || block === null || typeof block !== "object" || Array.isArray(block)) {
    return [];
  }
  const rec = block as Record<string, unknown>;
  const out: ToolConfigNotice[] = [];
  const closed = checks.closed;
  if (closed !== undefined) {
    for (const key of Object.keys(rec)) {
      if (closed.keys.includes(key)) continue;
      out.push({ path: pathJoin(init.where, key), message: `is not a setting: ${closed.fix}.` });
    }
  }
  for (const key of checks.refused?.keys ?? []) {
    if (Object.hasOwn(rec, key)) {
      out.push({
        path: pathJoin(init.where, key),
        message: `is not accepted: ${checks.refused?.fix}.`,
      });
    }
  }
  const origins = checks.origins;
  if (origins === undefined) return out;
  const [first, ...rest] = origins.keys;
  if (first === undefined) return out;
  const both = rest.find((k) => Object.hasOwn(rec, k));
  if (origins.onlyOne === true && Object.hasOwn(rec, first) && both !== undefined) {
    out.push({
      path: init.where,
      message: `sets both ${first} and ${both}. Write the list once, as ${first}.`,
    });
    return out;
  }
  // Read the list as the registrar does, `a ?? b`: the first spelling that is
  // set wins, and with none set the last one's value (`null` included) is
  // what a registrar with `onlyOne` checks; the others default to empty.
  const key =
    origins.keys.find((k) => rec[k] !== undefined && rec[k] !== null) ??
    origins.keys[origins.keys.length - 1] ??
    first;
  const value = rec[key];
  if (value === undefined || (value === null && origins.onlyOne !== true)) return out;
  const listPath = pathJoin(init.where, key);
  const example = origins.httpsOnly === true ? "https://ipfs.io" : "https://api.example.com";
  // A registrar that iterates its list (`for … of`) takes "" as empty.
  if (value === "" && origins.onlyOne !== true) return out;
  if (!Array.isArray(value)) {
    out.push({
      path: listPath,
      message: `must be a list of origins, for example ["${example}"].`,
    });
    return out;
  }
  value.forEach((entry, i) => {
    const at = pathJoin(listPath, i);
    if (typeof entry === "string" && envRefName(entry) !== undefined) return;
    const problem = originProblem(entry, origins.httpsOnly === true);
    if (problem !== undefined) out.push({ path: at, message: problem });
  });
  return out;
}

/** Why one allow-list entry is not an origin the registrar accepts, or undefined. */
function originProblem(entry: unknown, httpsOnly: boolean): string | undefined {
  const scheme = httpsOnly ? "https" : "http or https";
  if (typeof entry !== "string") {
    return `must be an origin written as a string, such as "https://api.example.com".`;
  }
  // A bare host (`api.example.com`, `localhost:8080`) first: the second one
  // even parses, as a URL whose scheme is `localhost:`.
  if (/^[A-Za-z0-9.-]+(:\d+)?$/.test(entry)) {
    return `"${entry}" is not an origin: it has no scheme. Write "https://${entry}".`;
  }
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    // Not repeated: what fails to parse here is most often a provider URL
    // written without its scheme, and the provider's key is in its path.
    return `is not an origin — ${
      /^[a-z][a-z0-9+.-]*:\/\//i.test(entry)
        ? "check the host and the port"
        : "it must start with https:// (or http://)"
    }. Write it as https://host[:port]; the value is not repeated here, because a provider keeps its key in the path.`;
  }
  const ok = httpsOnly
    ? url.protocol === "https:"
    : url.protocol === "https:" || url.protocol === "http:";
  if (!ok) {
    return `"${url.protocol}//${url.host}" is not ${scheme}. Write it as https://host[:port].`;
  }
  return undefined;
}

/** An environment to read references from: `process.env`, or a test's map. */
export type ToolConfigEnv = Readonly<Record<string, string | undefined>>;

/** The sentence an unset `$VAR` stops a boot with: thrown by {@link resolveToolConfigEnv}, printed by a daemon's boot check. */
function unsetToolConfigEnvMessage(path: string, name: string): string {
  return `${path} reads $${name}, but ${name} is not set. Set ${name} in the environment the harness starts in.`;
}

/**
 * Replace every `$VAR` string in a block with the variable's value. Throws
 * `BuiltinToolError` naming the variable (never a value) when one is unset or
 * empty. Returns the values read, so a caller can keep them out of messages.
 */
export function resolveToolConfigEnv(
  value: unknown,
  where: string,
  env: ToolConfigEnv,
): {
  readonly value: unknown;
  readonly secrets: ReadonlyArray<{ readonly name: string; readonly value: string }>;
} {
  const secrets: Array<{ name: string; value: string }> = [];
  const visit = (node: unknown, path: string): unknown => {
    if (typeof node === "string") {
      const name = envRefName(node);
      if (name === undefined) return node;
      const read = env[name];
      if (read === undefined || read === "") {
        throw new BuiltinToolError(unsetToolConfigEnvMessage(path, name));
      }
      secrets.push({ name, value: read });
      return read;
    }
    if (Array.isArray(node)) return node.map((item, i) => visit(item, pathJoin(path, i)));
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = visit(v, pathJoin(path, k));
      }
      return out;
    }
    return node;
  };
  return { value: visit(value, where), secrets };
}

/**
 * Call a registrar with a block whose `$VAR` references are read from `env`
 * first. What the environment supplied never appears in an error: a message
 * that quotes a value read that way is rewritten to name the variable
 * instead, and loses the original error's stack and cause, which would carry
 * the value too.
 */
export function applyToolConfig(
  registrar: (config: never) => void,
  config: unknown,
  where: string,
  env: ToolConfigEnv,
): void {
  const { value, secrets } = resolveToolConfigEnv(config, where, env);
  try {
    (registrar as (config: unknown) => void)(value);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const leaked = secrets.filter((s) => message.includes(s.value));
    if (leaked.length === 0) throw err;
    let clean = message;
    for (const s of leaked) clean = clean.split(s.value).join(`$${s.name}`);
    throw new BuiltinToolError(`${where === "" ? "chains" : where}: ${clean}`);
  }
}

/**
 * The source line a bundle runs for one registration. A block with no `$VAR`
 * reference is a plain call, as in every release before; one with a
 * reference goes through {@link applyToolConfig}, so the value is read from
 * the environment at boot and never written into the bundle.
 */
export function renderToolConfigInit(init: ToolConfigInit): {
  readonly line: string;
  readonly readsEnv: boolean;
} {
  const json = JSON.stringify(init.config);
  if (init.literal === true || toolConfigEnvRefs(init.config, init.where).length === 0) {
    return { line: `${init.initSymbol}(${json});`, readsEnv: false };
  }
  return {
    line: `applyToolConfig(${init.initSymbol}, ${json}, ${JSON.stringify(init.where)}, process.env);`,
    readsEnv: true,
  };
}

/**
 * The checks a daemon shape's bundle runs among its registrations: one list
 * per registration of `plan`, in order, to run just before it. A list holds a
 * statement for each variable its block reads that no earlier registration
 * read, naming the first place it is read. An unset or empty variable prints
 * the sentence {@link resolveToolConfigEnv} throws and exits 2, as the
 * daemons' other boot gates do (a channel's missing secrets, a crew's empty
 * stdin), instead of exiting 1 with an uncaught error's stack.
 *
 * So the boot stops where the registration reading the variable would have
 * thrown, naming the same variable at the same path. The registrations ahead
 * of it run as they always have, and one that refuses its block at boot still
 * stops the boot with its own error. Every list is empty when no block reads
 * a variable, so such a bundle keeps its bytes.
 *
 * `plan` is one resolve's. A crew resolves each role on its own, so each role
 * module checks only its own variables, ahead of its own registrations. The
 * modules load one after another, so when a later role's check stops the boot,
 * an earlier role's registrations have already run.
 *
 * Plain code with no import, on purpose: a compiled bundle runs the
 * `@crewhaus` packages of the version that compiled it, so a check inside a
 * package would reach bundles only once that version is published, and a new
 * import would break them. Written into the bundle, it needs nothing new from
 * any package.
 */
export function renderToolConfigEnvGate(
  plan: ReadonlyArray<ToolConfigInit>,
): ReadonlyArray<ReadonlyArray<string>> {
  const named = new Set<string>();
  return plan.map((init) => {
    const lines: string[] = [];
    if (init.literal === true) return lines;
    for (const { path, name } of toolConfigEnvRefs(init.config, init.where)) {
      if (named.has(name)) continue;
      named.add(name);
      const sentence = JSON.stringify(`${unsetToolConfigEnvMessage(path, name)}\n`);
      lines.push(
        `if (!process.env[${JSON.stringify(name)}]) { process.stderr.write(${sentence}); process.exit(2); }`,
      );
    }
    return lines;
  });
}

// ---------------------------------------------------------------------------
// the chain blocks
// ---------------------------------------------------------------------------

/** A spec secret as the IR carries it. Structural: this package does not import the IR. */
type SecretRefLike =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "env"; readonly name: string };

/** The spec's chain blocks as the IR carries them. Structural, for the same reason. */
export type SpecChainBlocks = {
  readonly chains?: ReadonlyArray<{
    readonly id: string;
    readonly rpcUrls: ReadonlyArray<SecretRefLike>;
    readonly rpcPolicy: "single" | "quorum" | "fallback";
    readonly finality: ChainBootConfig["chains"][number]["finality"];
    readonly reorgTolerant: boolean;
  }>;
  readonly wallets?: ReadonlyArray<{
    readonly id: string;
    readonly chainId: string;
    readonly custody: "user-controlled" | "kms" | "hsm" | "local";
    readonly signingPolicy: "explicit-user-approval" | "policy-gated" | "automated";
  }>;
  readonly contracts?: ReadonlyArray<{ readonly id: string; readonly address: string }>;
  readonly transactionPolicy?: ChainBootConfig["transactionPolicy"];
};

/**
 * The argument every `chains`-sourced registrar receives, or `undefined` when
 * the spec declares no chain. An `$VAR` RPC URL stays a `$VAR` string here and
 * is read at boot by {@link applyToolConfig}, like any tool_config reference.
 */
export function chainBootConfig(blocks: SpecChainBlocks | undefined): ChainBootConfig | undefined {
  const chains = blocks?.chains ?? [];
  if (chains.length === 0) return undefined;
  const wallets = blocks?.wallets ?? [];
  const contracts = blocks?.contracts ?? [];
  return {
    chains: chains.map((c) => ({
      chainId: c.id,
      rpcUrls: c.rpcUrls.map((r) => (r.kind === "env" ? `$${r.name}` : r.value)),
      rpcPolicy: c.rpcPolicy,
      finality: c.finality,
      reorgTolerant: c.reorgTolerant,
    })),
    ...(wallets.length > 0
      ? {
          wallets: wallets.map((w) => ({
            id: w.id,
            chainId: w.chainId,
            custody: w.custody,
            signingPolicy: w.signingPolicy,
          })),
        }
      : {}),
    ...(contracts.length > 0
      ? { contracts: contracts.map((c) => ({ id: c.id, address: c.address })) }
      : {}),
    ...(blocks?.transactionPolicy !== undefined
      ? { transactionPolicy: blocks.transactionPolicy }
      : {}),
  };
}

/**
 * The `chains`-sourced registrations the listed tools need, in the order the
 * tools name them. Empty when the spec declares no chain: the tools then
 * refuse every call and say what to write.
 */
export function planChainInits(
  tools: ReadonlyArray<string>,
  blocks: SpecChainBlocks | undefined,
): ReadonlyArray<ToolConfigInit> {
  const config = chainBootConfig(blocks);
  if (config === undefined) return [];
  const out: ToolConfigInit[] = [];
  for (const key of tools) {
    const symbol = entryOf(key)?.chainSymbol;
    if (symbol === undefined || out.some((i) => i.initSymbol === symbol)) continue;
    out.push({
      key: "chains",
      package: TOOL_BOOT_REGISTRARS[symbol]?.package ?? "",
      initSymbol: symbol,
      config,
      // Empty, so a path inside the config reads `chains[0].rpcUrls[0]`.
      where: "",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// the repositories block
// ---------------------------------------------------------------------------

/** One repository binding as the IR carries it. Structural: this package does not import the IR. */
export type RepositoryBindingConfig = {
  readonly name: string;
  readonly host: "github";
  readonly repo: string;
  readonly base: string;
  readonly branchPrefix: string;
  readonly checks: ReadonlyArray<ReadonlyArray<string>>;
  readonly checkTimeoutMs: number;
  readonly checkImage?: string;
  readonly pullRequests: {
    readonly draft: boolean;
    readonly maxFiles: number;
    readonly maxLines: number;
    readonly revalidate: "rebase" | "refresh";
    readonly require: ReadonlyArray<"checks" | "acceptance">;
  };
  readonly server: { readonly api: string; readonly git: string };
  readonly allowPrivateTarget?: true;
};

/** The spec's `repositories` and `intent`, and the judge its `evaluation` names. */
export type SpecRepositoryBlocks = {
  readonly repositories?: ReadonlyArray<RepositoryBindingConfig>;
  readonly intent?: {
    readonly purpose: string;
    readonly serves?: ReadonlyArray<string>;
    readonly outcomes?: ReadonlyArray<string>;
    readonly excludes?: ReadonlyArray<string>;
  };
  readonly evaluation?: {
    readonly grader: {
      readonly type: string;
      readonly model?: string;
      readonly judges?: ReadonlyArray<string>;
      readonly params?: unknown;
    };
  };
  /**
   * The agreement, as the IR carries it: `localChecks` is the owner's confirmed line "Runs
   * your project's checks on this computer" (#517).
   */
  readonly permissions?: { readonly decisionPolicy?: { readonly localChecks?: true } };
  /** The revision of the spec text this build is made from ({@link stampedBlocks}). */
  readonly specHash?: string;
};

/** A spec's blocks with the revision of its text beside them; the same blocks without one. */
export function stampedBlocks<T extends object>(
  blocks: T,
  specHash: string | undefined,
): T & Pick<SpecRepositoryBlocks, "specHash"> {
  return specHash === undefined ? blocks : { ...blocks, specHash };
}

/** What every `repositories`-sourced registrar receives. */
export type RepositoryBootConfig = {
  readonly repositories: ReadonlyArray<RepositoryBindingConfig>;
  /** The NAME of the variable that holds the code host's token, never its value. */
  readonly tokenEnv?: string;
  /** The acceptance judge's input, and nothing else's. */
  readonly intent?: NonNullable<SpecRepositoryBlocks["intent"]>;
  /** The model the acceptance check judges with; its own default when absent. */
  readonly judge?: { readonly model: string; readonly params?: unknown };
  /**
   * The owner confirmed that the checks may run on this computer when no sandbox backend
   * is there. Carried only when the agreement says so.
   */
  readonly localChecks?: true;
  /**
   * The revision of the spec text the build was made from. Home acts on the bindings a boot
   * writes only while this is the active deployment's.
   */
  readonly specHash?: string;
};

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The spec's own in-loop judge: its one model, else the first of its panel. */
function judgeOf(
  evaluation: SpecRepositoryBlocks["evaluation"],
): RepositoryBootConfig["judge"] | undefined {
  const grader = evaluation?.grader;
  if (grader === undefined || grader.type !== "llm_judge") return undefined;
  const model = grader.model ?? grader.judges?.[0];
  if (model === undefined) return undefined;
  return { model, ...(grader.params !== undefined ? { params: grader.params } : {}) };
}

/** `tool_config.codehost.token_env` at a site, when it is a variable's name. */
function tokenEnvOf(site: ToolSite): string | undefined {
  for (const [key, block] of Object.entries(site.toolConfigs ?? {})) {
    if (key.toLowerCase() !== CODEHOST_KEY) continue;
    if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
    const named =
      (block as Record<string, unknown>)["token_env"] ??
      (block as Record<string, unknown>)["tokenEnv"];
    if (typeof named === "string" && ENV_NAME_RE.test(named)) return named;
  }
  return undefined;
}

/**
 * The `repositories`-sourced registrations the listed tools need: one, when a listed tool is
 * a workspace tool and the spec declares `repositories`. The token variable's NAME is copied
 * from the site's `tool_config.codehost`, whose own registrar is planned only when a codehost
 * tool is listed; two sites that name different variables are an error, since one process
 * holds one. The config is literal: nothing in it is read from the environment at boot.
 */
export function planRepositoryInits(
  sites: ReadonlyArray<ToolSite>,
  blocks: SpecRepositoryBlocks | undefined,
): ReadonlyArray<ToolConfigInit> {
  const repositories = blocks?.repositories ?? [];
  if (repositories.length === 0) return [];
  const out: ToolConfigInit[] = [];
  for (const key of sites.flatMap((s) => s.tools)) {
    const symbol = entryOf(key)?.repositorySymbol;
    if (symbol === undefined || out.some((i) => i.initSymbol === symbol)) continue;
    const reading = sites.filter((s) =>
      s.tools.some((t) => entryOf(t)?.repositorySymbol === symbol),
    );
    const named = [...new Set(reading.map(tokenEnvOf).filter((n) => n !== undefined))];
    if (named.length > 1) {
      throw new BuiltinToolError(
        `${reading.map(sitePath).join(" and ")} name different variables under codehost.token_env for ${labelOf(symbol)}. One process reads one: name the same variable in both.`,
      );
    }
    const judge = judgeOf(blocks?.evaluation);
    const config: RepositoryBootConfig = {
      repositories: repositories.map((r) => ({ ...r })),
      ...(named[0] !== undefined ? { tokenEnv: named[0] } : {}),
      ...(blocks?.intent !== undefined ? { intent: blocks.intent } : {}),
      ...(judge !== undefined ? { judge } : {}),
      ...(blocks?.permissions?.decisionPolicy?.localChecks === true
        ? { localChecks: true as const }
        : {}),
      ...(blocks?.specHash !== undefined ? { specHash: blocks.specHash } : {}),
    };
    out.push({
      key: "repositories",
      package: TOOL_BOOT_REGISTRARS[symbol]?.package ?? "",
      initSymbol: symbol,
      config,
      where: "",
      literal: true,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// what a bundle README says about a builtin
// ---------------------------------------------------------------------------

/** One README row's facts for a builtin: read off the table, never guessed from its name. */
export type ReadmeToolFact = {
  /** `external` when the tool crosses a network or process boundary. */
  readonly scope: "external" | "built-in";
  readonly notes: ReadonlyArray<string>;
};

/**
 * The facts a bundle README prints for each builtin its sites register, by
 * spec key or registered name. `configured by` appears only when this bundle
 * really calls the tool's registrar — a block the boot rule does not deliver
 * is not reported as configuring anything. Sites whose blocks conflict are
 * the compiler's to refuse; here the first block is reported.
 */
export function readmeToolFacts(
  sites: ReadonlyArray<ToolSite>,
  blocks?: SpecChainBlocks & SpecRepositoryBlocks,
): (name: string) => ReadmeToolFact | undefined {
  const check = checkToolConfigs(sites);
  const bySymbol = new Map<string, string>();
  for (const init of check.inits) bySymbol.set(init.initSymbol, init.where);
  const chainsDeclared = chainBootConfig(blocks) !== undefined;
  const repositoriesDeclared = (blocks?.repositories ?? []).length > 0;
  return (name) => {
    const builtin = builtinFor(name);
    if (builtin === undefined) return undefined;
    const { entry } = builtin;
    const notes: string[] = [];
    if (entry.sandbox === true) notes.push("sandboxed");
    if (entry.justify === true) notes.push("every call carries a justification");
    const where = entry.initSymbol !== undefined ? bySymbol.get(entry.initSymbol) : undefined;
    if (where !== undefined) notes.push(`configured by \`${where}\``);
    if (entry.chainSymbol !== undefined) {
      notes.push(chainsDeclared ? "chains from the `chains` block" : "needs a `chains` block");
    }
    if (entry.repositorySymbol !== undefined) {
      notes.push(
        repositoriesDeclared ? "configured by `repositories`" : "needs a `repositories` block",
      );
    }
    return { scope: entry.io !== undefined ? "external" : "built-in", notes };
  };
}

/**
 * What a spec writes to configure a builtin, for `crewhaus tools show`: its
 * package's documented `tool_config` key, and a `chains` block for a tool
 * that reads a chain. Undefined for a tool that takes no configuration.
 */
export function toolConfigHint(key: string): string | undefined {
  const entry = entryOf(key);
  if (entry === undefined) return undefined;
  const parts: string[] = [];
  if (entry.initSymbol !== undefined) parts.push(`tool_config.${documentedKey(entry.initSymbol)}`);
  if (entry.chainSymbol !== undefined) parts.push("a chains block");
  if (entry.repositorySymbol !== undefined) parts.push("a repositories block");
  return parts.length > 0 ? parts.join(", and ") : undefined;
}
