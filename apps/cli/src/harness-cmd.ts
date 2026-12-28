import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  ensureDigestKey,
  readHarnessIdentity,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import {
  currentLocalIdentity,
  ensureHarnessIdentity,
  storedActorFor,
} from "@crewhaus/control-service";
/**
 * Hangar M1 — the `crewhaus harness` verb family: the CLI twin of the
 * machine-wide harness registry.
 *
 * Composes the three layers of the harness manager without duplicating any
 * of them:
 *   - `@crewhaus/harness-registry` — the registry FILE layer
 *     (`<registryRoot>/harnesses.json`): stable `hrn_` ids, groups, tags,
 *     pins, scan roots. All verbs here are thin drivers over its API.
 *   - `@crewhaus/harness-inventory` — discovery + per-harness inventory and
 *     health rollup (the `crewhaus fleet` core), joined onto registry rows
 *     for `list`/`show`.
 *   - `@crewhaus/preflight` — the typed will-it-boot checks behind
 *     `harness preflight`.
 *
 * Factored out of the entry file `index.ts` (which runs a top-level argv
 * switch and so cannot be imported by a test without executing the CLI).
 * Side-effect-free on import and directly unit-testable, mirroring
 * `route.ts` / `fleet.ts`: every function takes an injected environment
 * (`CREWHAUS_REGISTRY_ROOT` / `CREWHAUS_NO_REGISTRY` are read from it, not
 * from ambient `process.env`, when a caller supplies one) and returns lines
 * + an exit code instead of writing to stdout. Bad arguments throw plain
 * `Error`s; the entry file routes them through `die()` like `route` does.
 */
import { yamlFaultWords } from "@crewhaus/errors";
import {
  type BaselineEntry,
  baselineKeyFor,
  clearedPinOf,
  heldBecause,
  lineageOfEntry,
  readBaselines,
  readRunIndexLatest,
} from "@crewhaus/eval-report";
import {
  type BuildInventoryDeps,
  type EvalHealthReader,
  HARNESS_SPEC_FILENAME,
  type HarnessHealth,
  type HarnessInventory,
  type SpecHeader,
  buildHarnessHealth,
  buildHarnessInventory,
  discoverHarnesses,
  healthMark,
  readSpecHeader,
} from "@crewhaus/harness-inventory";
import {
  type HangarHarnessEntry,
  type HangarRegistry,
  openHangarRegistry,
  resolveHangarRoot,
} from "@crewhaus/harness-registry";
import {
  buildSpawnEnv,
  harnessHookDisclosures,
  loadEnvChain,
  readBundleStamp,
  resolveBundle,
} from "@crewhaus/harness-supervisor";
import {
  type HarnessFeatureSupport,
  SUPPORT_MANIFEST,
  declaredFeatures,
  featureSupport,
  shapeCells,
} from "@crewhaus/ir/support";
import { preflightHarness } from "@crewhaus/preflight";
import { createFileBackedRegistry } from "@crewhaus/spec-registry";
import { parse as parseYaml } from "yaml";
import { droppedEnvLine, envChainLines } from "./env-chain-view";
import type { CliFamily } from "./verbs";

/** What a verb returns: lines for stdout + the process exit code. */
export type HarnessCommandResult = {
  readonly lines: readonly string[];
  /** 2: a bad argument the verb answers itself (an unknown `--shape`). */
  readonly exitCode: 0 | 1 | 2;
};

export type HarnessCommandOptions = {
  /** Environment the registry (CREWHAUS_REGISTRY_ROOT / CREWHAUS_NO_REGISTRY
   *  / CREWHAUS_WATCHME_ROOT) and preflight consult. Injected by tests so
   *  they never touch the real `~/.crewhaus`; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock (epoch ms) for scan/registration stamps; injected by tests. */
  readonly now?: () => number;
};

const HARNESS_USAGE_LINES: readonly string[] = [
  "usage:",
  "  crewhaus harness list [--group <name>] [--json]   every registered harness, joined with",
  "                                                    the on-disk inventory",
  "  crewhaus harness show <dir|hrn_id> [--json]       one harness: registry entry + inventory",
  "                                                    row + health rollup",
  "  crewhaus harness add <dir>                        register a directory (origin: manual)",
  "  crewhaus harness remove <dir|hrn_id>              drop the registry row (the directory",
  "                                                    itself is never touched)",
  "  crewhaus harness relocate <hrn_id> <newDir>       point an entry at a moved directory",
  "                                                    (same id)",
  "  crewhaus harness group <name> [--add <dir|id>] [--remove <dir|id>] [--color <c>] [--order <n>]",
  "       [--member-order <n>] [--list]                bare form creates the group; --add/--remove",
  "                                                    manage membership. --order is the GROUP's",
  "                                                    order among groups; --member-order (with",
  "                                                    --add) is one MEMBER's boot order inside it.",
  "                                                    --list prints the boot order.",
  "  crewhaus harness tag <dir|id> (--add <tag> | --remove <tag>)",
  "  crewhaus harness pin <dir|id> [--off]             pinned entries survive prune prompts",
  "  crewhaus harness scan [--root <dir>]              discover harnesses (dirs carrying a",
  "                                                    crewhaus.yaml) under the given root — or",
  "                                                    all configured scan roots — and upsert",
  "                                                    each (origin: scan)",
  "  crewhaus harness preflight <dir|id> [--json]      typed will-it-boot checks (credentials,",
  "                                                    channel env, MCP refs, ports, bundle",
  "                                                    freshness); exits 1 on blocking findings",
  "  crewhaus harness adopt <dir|hrn_id> [--slug <s>]  adopt a harness on this machine: a group",
  "                                                    start includes it, and Home runs its jobs",
  "                                                    and checks its spec with the harness's own",
  "                                                    crewhaus; writes its harness.json when it",
  "                                                    has none",
  "  crewhaus harness fork <dir>                       give a copied harness its own id (a fresh",
  "                                                    harness.json) and register it",
  "  crewhaus harness capabilities [<dir|hrn_id>] [--json]",
  "                                                    which of the harness's settings take",
  "                                                    effect on its shape, as its bundle was",
  "                                                    compiled (default: the current directory);",
  "                                                    --shape <shape> lists every setting for a",
  "                                                    shape without a harness. Reads only.",
  "",
  "  The registry is one JSON file, <registry-root>/harnesses.json",
  "  (CREWHAUS_REGISTRY_ROOT, default ~/.crewhaus). CREWHAUS_NO_REGISTRY=1",
  "  turns every write into a no-op. run/compile/eval/dev self-register the",
  "  harnesses they touch (origin: run-hook), so `harness list` fills itself.",
  "",
  // HM-202 — the signpost back to `fleet`. The two verbs are different
  // ENTRY POINTS, not a migration: `harness` answers "what does this machine
  // have registered, wherever it lives", `fleet` answers "what is under this
  // directory right now". Both are kept indefinitely, so the help says so
  // rather than leaving an operator to guess which one is the survivor.
  "  `harness` is REGISTRY-centric: it lists what this machine has registered,",
  "  wherever those directories live, and backs the Hangar console",
  "  (`crewhaus hangar`). `crewhaus fleet` is the FILESYSTEM-centric twin — it",
  "  walks a --root and needs no registration. Both are supported; neither",
  "  replaces the other.",
];

/**
 * The `harness` family in the CLI's verb inventory (`verbs.ts`): each sub-verb
 * and the flags its parser takes. Every `parseVerbArgs` call below reads its
 * flags from here, and the key order is the order the unknown-verb message
 * lists them in.
 */
export const CLI_FAMILY = {
  verb: "harness",
  since: "0.8.0",
  sub: {
    list: { flags: { group: "value", json: "boolean" } },
    show: { flags: { json: "boolean" } },
    add: { flags: {} },
    remove: { flags: {} },
    relocate: { flags: {} },
    group: {
      flags: {
        add: "value",
        remove: "value",
        color: "value",
        order: "value",
        "member-order": "value",
        list: "boolean",
      },
    },
    tag: { flags: { add: "value", remove: "value" } },
    pin: { flags: { off: "boolean" } },
    scan: { flags: { root: "value" } },
    preflight: { flags: { json: "boolean" } },
    adopt: { flags: { slug: "value" } },
    fork: { flags: {} },
    capabilities: { flags: { json: "boolean", shape: "value" } },
  },
} as const satisfies CliFamily;

// ---------------------------------------------------------------------------
// Tiny per-verb flag parsing (route.ts posture: throw plain Errors)
// ---------------------------------------------------------------------------

type VerbFlagSpec = Readonly<Record<string, "value" | "boolean">>;

type VerbArgs = {
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
};

function parseVerbArgs(verb: string, argv: readonly string[], spec: VerbFlagSpec): VerbArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const kind = spec[name];
      if (kind === undefined) {
        const known = Object.keys(spec).map((k) => `--${k}`);
        throw new Error(
          `harness ${verb}: unknown flag "${a}"${known.length > 0 ? ` (expected: ${known.join(", ")})` : ""}`,
        );
      }
      if (kind === "value") {
        const v = argv[i + 1];
        if (v === undefined) throw new Error(`harness ${verb}: ${a} requires a value`);
        flags.set(name, v);
        i++;
      } else {
        flags.set(name, true);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function strFlag(args: VerbArgs, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function boolFlag(args: VerbArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

function requirePositional(verb: string, args: VerbArgs, index: number, what: string): string {
  const v = args.positional[index];
  if (v === undefined) throw new Error(`harness ${verb}: a ${what} argument is required`);
  return v;
}

/** A 1-based position flag. Rejects `0`, negatives, and `3abc` — a silently
 *  coerced order is one an operator would never find. */
function positiveInt(flag: string, raw: string): number {
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1 || String(n) !== raw.trim()) {
    throw new Error(`harness group: ${flag} must be a positive integer (got "${raw}")`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

function openRegistry(
  opts: HarnessCommandOptions,
  onWarn: (message: string) => void,
): HangarRegistry {
  return openHangarRegistry({
    onWarn,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
}

/** Look up a registry entry by absolute/relative dir or `hrn_` id, loudly. */
function requireEntry(reg: HangarRegistry, key: string): HangarHarnessEntry {
  const entry = reg.get(key);
  if (entry === undefined) {
    throw new Error(`no registered harness matches "${key}" — see \`crewhaus harness list\``);
  }
  return entry;
}

/** Lenient spec-header read for a registered dir: a missing directory or an
 *  unreadable/absent crewhaus.yaml degrades to undefined — the row still
 *  renders from the registry's own descriptive fields. */
function lenientHeader(dir: string): SpecHeader | undefined {
  try {
    return readSpecHeader(readFileSync(join(dir, HARNESS_SPEC_FILENAME), "utf-8"));
  } catch {
    return undefined;
  }
}

/** One line when registry writes are disabled, so a mutating verb that
 *  silently persisted nothing says so instead of lying. */
function disabledNote(reg: HangarRegistry): string[] {
  return reg.disabled
    ? ["note: CREWHAUS_NO_REGISTRY is set — registry writes are disabled, nothing was persisted"]
    : [];
}

function jsonLines(value: unknown): string[] {
  return JSON.stringify(value, null, 2).split("\n");
}

/**
 * The real reader seams for the inventory join — the same wiring `crewhaus
 * fleet` injects: the harness's own `.crewhaus/specs` registry manifest and
 * its `.crewhaus/evals/index.jsonl` (newest entry per runId).
 */
function inventoryDeps(): BuildInventoryDeps {
  return {
    readManifest: async (specName, registryRoot) => {
      try {
        const reg = createFileBackedRegistry({ rootDir: registryRoot });
        const manifest = await reg.manifest(specName);
        // An empty manifest (no versions, no pins) means "not registered".
        if (manifest.versions.length === 0 && Object.keys(manifest.pins).length === 0) {
          return undefined;
        }
        return manifest;
      } catch {
        return undefined;
      }
    },
    readEvalIndex: (evalsDir) =>
      readRunIndexLatest(evalsDir).map((e) => ({
        datasetName: e.datasetName,
        passRate: e.passRate,
        ts: e.ts,
      })),
  };
}

/** The baseline-comparison eval-health reader `fleet status` and
 *  `harness list` both wire: healthy unless the newest run for a pinned
 *  LINEAGE fell below that baseline run's pass rate. With no live pin, a lineage
 *  is held to what an agent's tool cleared there, as `crewhaus eval` holds it,
 *  and one where that cannot be told needs attention. Exported because the
 *  entry file's `crewhaus fleet status` wires the very same reader — the two
 *  copies drifted apart once already (one learned the 0.6.0 lineage key and
 *  the other did not), so there is exactly one now. */
export const readEvalHealth: EvalHealthReader = (evalsDir) => {
  const runs = readRunIndexLatest(evalsDir);
  if (runs.length === 0) return { healthy: true, note: "no runs recorded" };
  const baselines = readBaselines(evalsDir);
  const baselineList: BaselineEntry[] = Object.values(baselines);
  const armOf = (e: Pick<BaselineEntry, "datasetName" | "armId" | "routing">): string =>
    `${e.datasetName}${e.armId !== undefined ? `#${e.armId}` : e.routing !== undefined ? "#routed" : ""}`;
  const untold: string[] = [];
  for (const [key, run] of new Map(runs.map((r) => [baselineKeyFor(lineageOfEntry(r)), r]))) {
    if (Object.hasOwn(baselines, key)) continue;
    const held = clearedPinOf(evalsDir, key, runs);
    if (held.state === "cleared") baselineList.push(held.pin);
    if (held.state === "unknown") {
      untold.push(`cannot tell what ${armOf(run)} is held to (${heldBecause(held)})`);
    }
  }
  if (baselineList.length === 0 && untold.length === 0) {
    return { healthy: true, note: `${runs.length} run(s), no baseline pinned` };
  }
  let regressed = false;
  const notes: string[] = [];
  for (const b of baselineList) {
    // 0.6.0 §6.1 — match on the run's full LINEAGE, not just (spec, dataset).
    // A routed harness records one row per ARM; matching on the pair alone
    // would compare the cheap arm's newest run against the strong arm's
    // baseline and report a fleet-wide regression that never happened.
    const baselineLineageKey = baselineKeyFor(lineageOfEntry(b));
    const forKey = runs
      .filter((r) => baselineKeyFor(lineageOfEntry(r)) === baselineLineageKey)
      .sort((x, y) => (x.ts < y.ts ? -1 : 1));
    const latest = forKey[forKey.length - 1];
    const baselineRun = runs.find((r) => r.runId === b.runId);
    if (latest === undefined || baselineRun === undefined) continue;
    if (latest.passRate < baselineRun.passRate) {
      regressed = true;
      notes.push(
        `${armOf(b)} ${(latest.passRate * 100).toFixed(0)}% < baseline ${(baselineRun.passRate * 100).toFixed(0)}%`,
      );
    }
  }
  if (regressed) {
    return { healthy: false, note: [`below baseline: ${notes.join("; ")}`, ...untold].join("; ") };
  }
  return untold.length > 0
    ? { healthy: false, note: untold.join("; "), state: "not_measured" }
    : { healthy: true, note: "all baselines held" };
};

// ---------------------------------------------------------------------------
// Rendering (fleet's bullet style, so the two views read as one family)
// ---------------------------------------------------------------------------

/** The registry half of a row: identity, provenance, user-managed fields. */
function entryLines(e: HangarHarnessEntry, header: SpecHeader | undefined): string[] {
  const lines: string[] = [`• ${e.specName}  (${e.dir})`];
  const shape = header?.target ?? e.target;
  const model = header?.model ?? "?";
  lines.push(`    shape=${shape} model=${model}`);
  const facts = [
    `id=${e.id}`,
    `origin=${e.origin}${e.originDetail !== "" ? `/${e.originDetail}` : ""}`,
  ];
  if (e.pinned) facts.push("pinned");
  if (e.groups.length > 0) facts.push(`groups: ${[...e.groups].join(", ")}`);
  if (e.tags.length > 0) facts.push(`tags: ${[...e.tags].join(", ")}`);
  lines.push(`    ${facts.join("  ")}`);
  if (e.missingSince !== null) {
    lines.push(`    ⚠ missing since ${e.missingSince} — relocate or remove`);
  }
  return lines;
}

/** The inventory half of a row, matching `fleet list`'s per-harness lines. */
function inventoryRowLines(inv: HarnessInventory): string[] {
  const lines: string[] = [];
  const ver = inv.registry.latestVersion ?? "unregistered";
  const pins = Object.entries(inv.registry.pins);
  const pinStr = pins.length === 0 ? "no pins" : pins.map(([e, v]) => `${e}→${v}`).join(", ");
  lines.push(`    registry=${ver}  pins: ${pinStr}`);
  if (inv.lastEval !== undefined) {
    lines.push(
      `    last eval: ${(inv.lastEval.passRate * 100).toFixed(1)}% pass (${inv.lastEval.datasetName}, ${inv.lastEval.ts})`,
    );
  } else {
    lines.push("    last eval: none recorded");
  }
  lines.push(`    sessions=${inv.sessionCount}  feedback=${inv.feedbackCount}`);
  if (inv.specUnreadable) lines.push("    ⚠ spec file unreadable");
  return lines;
}

/** The health rollup for `show`, matching `fleet status`'s flag line. */
function healthLines(h: HarnessHealth): string[] {
  const flags: string[] = [];
  flags.push(h.registered ? "registered" : "unregistered");
  flags.push(h.evalHealthy ? "eval:ok" : "eval:attention");
  if (h.openIncidents > 0) flags.push(`incidents:${h.openIncidents}`);
  if (h.hasAudit) flags.push("audit");
  const lines = [`    health ${healthMark(h)}: ${flags.join("  ")}`, `    eval: ${h.evalNote}`];
  if (h.pinnedEnvs.length > 0) lines.push(`    pinned envs: ${h.pinnedEnvs.join(", ")}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

function harnessList(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("list", argv, CLI_FAMILY.sub.list.flags);
  const group = strFlag(args, "group");
  let entries = reg.list();
  if (group !== undefined) entries = entries.filter((e) => e.groups.includes(group));
  const rows = entries.map((entry) => ({ entry, header: lenientHeader(entry.dir) }));
  if (boolFlag(args, "json")) {
    return {
      lines: jsonLines(rows.map(({ entry, header }) => ({ ...entry, header: header ?? null }))),
      exitCode: 0,
    };
  }
  if (rows.length === 0) {
    const scoped = group !== undefined ? ` in group "${group}"` : "";
    return {
      lines: [
        `no harnesses registered${scoped} (registry ${reg.path}) — try \`crewhaus harness add <dir>\` or \`crewhaus harness scan --root <dir>\``,
      ],
      exitCode: 0,
    };
  }
  const scoped = group !== undefined ? ` in group "${group}"` : "";
  const lines: string[] = [
    `${rows.length} registered harness(es)${scoped} (registry ${reg.path}):`,
    "",
  ];
  for (const { entry, header } of rows) lines.push(...entryLines(entry, header));
  return { lines, exitCode: 0 };
}

async function harnessShow(
  reg: HangarRegistry,
  argv: readonly string[],
): Promise<HarnessCommandResult> {
  const args = parseVerbArgs("show", argv, CLI_FAMILY.sub.show.flags);
  const key = requirePositional("show", args, 0, "<dir|hrn_id>");
  const entry = requireEntry(reg, key);
  const alive = entry.missingSince === null && existsSync(entry.dir);
  let inventory: HarnessInventory | undefined;
  let health: HarnessHealth | undefined;
  if (alive) {
    inventory = await buildHarnessInventory(
      { dir: entry.dir, specPath: join(entry.dir, HARNESS_SPEC_FILENAME) },
      inventoryDeps(),
    );
    health = await buildHarnessHealth(inventory, readEvalHealth);
  }
  // The env chain the daemon would really read — including shared fleet
  // files declared in `manager.envFiles`, which resolve outside the harness
  // and are otherwise invisible from here.
  const envFiles = alive ? loadEnvChain(entry.dir, { nodeEnv: process.env["NODE_ENV"] }).refs : [];
  // The operator steps a supervised start of this harness will run, and how
  // each last went — a hook that exists is a fact about the harness, not
  // something you should have to open settings.json to discover.
  const hooks = alive ? harnessHookDisclosures(entry.dir) : [];
  // Loader settings the env files name, which a supervised start leaves out: names only.
  const { dropped: droppedEnv, loaderFileUnread } = alive
    ? buildSpawnEnv({ harnessRoot: entry.dir, processEnv: process.env })
    : { dropped: [], loaderFileUnread: false };
  if (boolFlag(args, "json")) {
    return {
      lines: jsonLines({
        entry,
        inventory: inventory ?? null,
        health: health ?? null,
        envFiles,
        droppedEnv,
        loaderFileUnread,
        hooks,
      }),
      exitCode: 0,
    };
  }
  const lines = entryLines(entry, inventory?.header ?? lenientHeader(entry.dir));
  if (inventory !== undefined) lines.push(...inventoryRowLines(inventory));
  if (health !== undefined) lines.push(...healthLines(health));
  lines.push(...envChainLines(envFiles, "    "));
  if (droppedEnv.length > 0) {
    lines.push(`    ${droppedEnvLine(droppedEnv, loaderFileUnread)}`);
  }
  for (const hook of hooks) {
    const last =
      hook.lastRunAt === undefined
        ? hook.neverRanDespiteRuns === true
          ? "never run (this harness HAS runs — they did not get it)"
          : "never run"
        : `last ${hook.lastRunOk === true ? "ok" : "FAILED"} ${hook.lastRunAt}`;
    lines.push(`    hook ${hook.name}: \`${hook.declaredAs}\` · ${last}`);
  }
  lines.push(`    registered ${entry.registeredAt}  last seen ${entry.lastSeen}`);
  if (entry.notes !== "") lines.push(`    notes: ${entry.notes}`);
  return { lines, exitCode: 0 };
}

function harnessAdd(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("add", argv, CLI_FAMILY.sub.add.flags);
  const dir = resolve(requirePositional("add", args, 0, "<dir>"));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`harness add: no directory at ${dir}`);
  }
  const lines: string[] = [];
  const header = lenientHeader(dir);
  // Warn-not-fail on a missing/unreadable spec: registering a directory the
  // user is still scaffolding is legitimate; the list view keeps flagging it.
  if (header === undefined) {
    lines.push(
      `⚠ no readable ${HARNESS_SPEC_FILENAME} in ${dir} — registered anyway (the inventory join will show it as spec-less until one exists)`,
    );
  }
  const existing = reg.get(dir);
  const entry = reg.upsert({
    dir,
    ...(header?.name !== undefined ? { specName: header.name } : {}),
    ...(header?.target !== undefined ? { target: header.target } : {}),
    origin: "manual",
    originDetail: "harness add",
  });
  lines.push(
    `${existing === undefined ? "registered" : "refreshed"} ${entry.specName} (${entry.id}) at ${entry.dir}`,
  );
  lines.push(...disabledNote(reg));
  return { lines, exitCode: 0 };
}

/** Register a directory that is not registered yet, the way `harness add` does. */
function registerDir(reg: HangarRegistry, dir: string, originDetail: string): HangarHarnessEntry {
  const header = lenientHeader(dir);
  return reg.upsert({
    dir,
    ...(header?.name !== undefined ? { specName: header.name } : {}),
    ...(header?.target !== undefined ? { target: header.target } : {}),
    origin: "manual",
    originDetail,
  });
}

async function harnessAdopt(
  reg: HangarRegistry,
  argv: readonly string[],
  opts: HarnessCommandOptions,
): Promise<HarnessCommandResult> {
  const args = parseVerbArgs("adopt", argv, CLI_FAMILY.sub.adopt.flags);
  const key = requirePositional("adopt", args, 0, "<dir|hrn_id>");
  let entry = reg.get(key);
  if (entry === undefined) {
    const dir = resolve(key);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new Error(`no registered harness or directory matches "${key}"`);
    }
    entry = registerDir(reg, dir, "harness adopt");
  }
  const identity = ensureHarnessIdentity(entry.dir, entry.id);
  if (!identity.ok) throw new Error(`harness adopt: harness.json: ${identity.reason}`);
  // A harness.json that names an id no row holds re-keys the row on registration.
  if (identity.id !== entry.id) entry = registerDir(reg, entry.dir, "harness adopt");
  const key0 = await ensureDigestKey(entry.dir);
  if (key0.state !== "present") {
    throw new Error("harness adopt: the harness's digest key cannot be read; nothing was adopted");
  }
  const env = opts.env ?? process.env;
  const by = await storedActorFor(
    resolveHangarRoot(env),
    entry.dir,
    currentLocalIdentity(),
    key0.hmac,
  );
  const slugFlag = args.flags.get("slug");
  const adopted = reg.adopt(entry.id, by, typeof slugFlag === "string" ? { slug: slugFlag } : {});
  if (adopted === undefined) {
    throw new Error(`no registered harness matches "${key}" — see \`crewhaus harness list\``);
  }
  return {
    lines: [
      `adopted ${adopted.specName} (${adopted.id}) on this machine${
        adopted.slug !== undefined ? ` as ${adopted.slug}` : ""
      } — a group start includes it, and Home uses its own crewhaus for its jobs and spec checks`,
      ...disabledNote(reg),
    ],
    exitCode: 0,
  };
}

function harnessFork(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("fork", argv, CLI_FAMILY.sub.fork.flags);
  const dir = resolve(requirePositional("fork", args, 0, "<dir>"));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`harness fork: no directory at ${dir}`);
  }
  // A new id is a new harness to Home, so what it records under the old one is ended first.
  const held = reg.heldBy(dir);
  if (held !== undefined) throw new Error(`harness fork: ${held}`);
  const before = readHarnessIdentity(dir);
  const id = `hrn_${randomBytes(8).toString("hex")}`;
  const written = writeHarnessIdentity(dir, { id, createdAt: new Date().toISOString() });
  if (!written.ok) throw new Error(`harness fork: harness.json: ${written.reason}`);
  const entry = registerDir(reg, dir, "harness fork");
  return {
    lines: [
      `forked ${entry.specName}: its own id is ${entry.id}${
        before.state === "present" ? ` (was ${before.identity.id})` : ""
      }`,
      ...disabledNote(reg),
    ],
    exitCode: 0,
  };
}

function harnessRemove(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("remove", argv, CLI_FAMILY.sub.remove.flags);
  const key = requirePositional("remove", args, 0, "<dir|hrn_id>");
  const entry = requireEntry(reg, key);
  reg.remove(entry.id);
  return {
    lines: [
      `removed ${entry.specName} (${entry.id}) from the registry — the directory itself is untouched`,
      ...disabledNote(reg),
    ],
    exitCode: 0,
  };
}

function harnessRelocate(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("relocate", argv, CLI_FAMILY.sub.relocate.flags);
  const key = requirePositional("relocate", args, 0, "<hrn_id>");
  const newDir = resolve(requirePositional("relocate", args, 1, "<newDir>"));
  const entry = requireEntry(reg, key);
  if (!existsSync(newDir) || !statSync(newDir).isDirectory()) {
    throw new Error(`harness relocate: no directory at ${newDir}`);
  }
  const from = entry.dir;
  // relocate() itself throws when newDir already belongs to another entry.
  const moved = reg.relocate(entry.id, newDir);
  if (moved === undefined) {
    throw new Error(`no registered harness matches "${key}" — see \`crewhaus harness list\``);
  }
  return {
    lines: [
      `relocated ${moved.specName} (${moved.id}): ${from} → ${moved.dir}`,
      ...disabledNote(reg),
    ],
    exitCode: 0,
  };
}

function harnessGroup(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("group", argv, CLI_FAMILY.sub.group.flags);
  const name = requirePositional("group", args, 0, "<name>");
  const addKey = strFlag(args, "add");
  const removeKey = strFlag(args, "remove");
  const color = strFlag(args, "color");
  const orderFlag = strFlag(args, "order");
  const memberOrderFlag = strFlag(args, "member-order");
  if (addKey !== undefined && removeKey !== undefined) {
    throw new Error("harness group: --add and --remove are mutually exclusive");
  }
  if (memberOrderFlag !== undefined && addKey === undefined) {
    throw new Error(
      "harness group: --member-order names ONE member's boot order, so it needs --add <dir|id> (--order is the GROUP's order among groups)",
    );
  }
  const memberOrder =
    memberOrderFlag !== undefined ? positiveInt("--member-order", memberOrderFlag) : undefined;

  const lines: string[] = [];
  // The bare form creates; every other form ensures the definition exists
  // (idempotent by name) and applies --color when given.
  const before = reg.listGroups().find((g) => g.name === name);
  const def = reg.addGroup({ name, ...(color !== undefined ? { color } : {}) });
  if (before === undefined) {
    lines.push(
      `group ${def.name} created (order ${def.order}${def.color !== "" ? `, color ${def.color}` : ""})`,
    );
  } else if (color !== undefined && color !== before.color) {
    lines.push(`group ${name} recolored to ${color}`);
  }

  if (orderFlag !== undefined) {
    const n = Number.parseInt(orderFlag, 10);
    if (Number.isNaN(n) || n < 1 || String(n) !== orderFlag.trim()) {
      throw new Error(`harness group: --order must be a positive integer (got "${orderFlag}")`);
    }
    const names = reg
      .listGroups()
      .map((g) => g.name)
      .filter((g) => g !== name);
    const at = Math.min(n - 1, names.length);
    names.splice(at, 0, name);
    reg.reorderGroups(names);
    lines.push(`group ${name} moved to position ${at + 1}`);
  }

  if (addKey !== undefined) {
    const entry = requireEntry(reg, addKey);
    if (entry.groups.includes(name)) {
      lines.push(`${entry.specName} (${entry.id}) is already in group ${name}`);
    } else {
      reg.setGroups(entry.id, [...entry.groups, name]);
      lines.push(`added ${entry.specName} (${entry.id}) to group ${name}`);
    }
    // `--add` on an existing member is how an order is CHANGED — there is no
    // second verb to remember, and re-adding is already idempotent.
    if (memberOrder !== undefined) {
      reg.setGroupOrder(entry.id, name, memberOrder);
      lines.push(`  boots at position ${memberOrder} in ${name}`);
    }
  }
  if (removeKey !== undefined) {
    const entry = requireEntry(reg, removeKey);
    if (!entry.groups.includes(name)) {
      lines.push(`${entry.specName} (${entry.id}) is not in group ${name}`);
    } else {
      reg.setGroups(
        entry.id,
        entry.groups.filter((g) => g !== name),
      );
      // Leaving the order behind would resurrect it if the member is ever
      // re-added, with a number nobody chose this time.
      reg.setGroupOrder(entry.id, name, undefined);
      lines.push(`removed ${entry.specName} (${entry.id}) from group ${name}`);
    }
  }

  // `--list` prints the BOOT ORDER — the walk `daemon start --group` will
  // take — rather than membership, because the order is the thing an
  // operator cannot otherwise see.
  if (boolFlag(args, "list")) {
    const members = reg.groupMembers(name);
    if (members.length === 0) {
      lines.push(`group ${name} has no members`);
    } else {
      lines.push(`group ${name} boots in this order (stop reverses it):`);
      members.forEach((m, index) => {
        const declared = m.groupOrder?.[name];
        lines.push(
          `  ${index + 1}. ${m.specName} (${m.target})  ${
            declared !== undefined ? `order ${declared}` : "no declared order"
          }  ${m.dir}`,
        );
      });
    }
  }

  if (lines.length === 0) lines.push(`group ${name} unchanged (order ${def.order})`);
  lines.push(...disabledNote(reg));
  return { lines, exitCode: 0 };
}

function harnessTag(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("tag", argv, CLI_FAMILY.sub.tag.flags);
  const key = requirePositional("tag", args, 0, "<dir|hrn_id>");
  const addTag = strFlag(args, "add");
  const removeTag = strFlag(args, "remove");
  if ((addTag === undefined) === (removeTag === undefined)) {
    throw new Error("harness tag: exactly one of --add <tag> or --remove <tag> is required");
  }
  const entry = requireEntry(reg, key);
  const lines: string[] = [];
  if (addTag !== undefined) {
    if (entry.tags.includes(addTag)) {
      lines.push(`${entry.specName} (${entry.id}) already carries tag ${addTag}`);
    } else {
      reg.setTags(entry.id, [...entry.tags, addTag]);
      lines.push(`tagged ${entry.specName} (${entry.id}) with ${addTag}`);
    }
  } else if (removeTag !== undefined) {
    if (!entry.tags.includes(removeTag)) {
      lines.push(`${entry.specName} (${entry.id}) does not carry tag ${removeTag}`);
    } else {
      reg.setTags(
        entry.id,
        entry.tags.filter((t) => t !== removeTag),
      );
      lines.push(`untagged ${entry.specName} (${entry.id}) — removed ${removeTag}`);
    }
  }
  lines.push(...disabledNote(reg));
  return { lines, exitCode: 0 };
}

function harnessPin(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("pin", argv, CLI_FAMILY.sub.pin.flags);
  const key = requirePositional("pin", args, 0, "<dir|hrn_id>");
  const off = boolFlag(args, "off");
  const entry = requireEntry(reg, key);
  reg.setPinned(entry.id, !off);
  return {
    lines: [`${off ? "unpinned" : "pinned"} ${entry.specName} (${entry.id})`, ...disabledNote(reg)],
    exitCode: 0,
  };
}

/** Containment by `relative()`, not a `${root}/` prefix: the separator is
 *  `\\` on Windows, so a prefix test silently matched nothing there. */
function isUnder(root: string, dir: string): boolean {
  const rel = relative(resolve(root), resolve(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function harnessScan(
  reg: HangarRegistry,
  argv: readonly string[],
  opts: HarnessCommandOptions,
): HarnessCommandResult {
  const args = parseVerbArgs("scan", argv, CLI_FAMILY.sub.scan.flags);
  const rootFlag = strFlag(args, "root");
  let roots: string[];
  if (rootFlag !== undefined) {
    const dir = resolve(rootFlag);
    // An explicitly scanned root becomes a configured scan root, so the next
    // bare `harness scan` covers it too.
    reg.addScanRoot({ dir });
    roots = [dir];
  } else {
    roots = reg.listScanRoots().map((r) => r.dir);
    if (roots.length === 0) {
      throw new Error(
        "harness scan: no scan roots configured — pass --root <dir> (it is remembered as a scan root for future scans)",
      );
    }
  }

  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  const lines: string[] = [];
  let added = 0;
  let refreshed = 0;
  for (const root of roots) {
    let found: ReturnType<typeof discoverHarnesses>;
    try {
      found = discoverHarnesses(root);
    } catch (err) {
      // A vanished/unreadable root must not abort the other roots' scans.
      lines.push(`⚠ ${root}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const h of found) {
      const header = lenientHeader(h.dir);
      const existing = reg.get(h.dir);
      reg.upsert({
        dir: h.dir,
        ...(header?.name !== undefined ? { specName: header.name } : {}),
        ...(header?.target !== undefined ? { target: header.target } : {}),
        origin: "scan",
        originDetail: root,
      });
      if (existing === undefined) added += 1;
      else refreshed += 1;
    }
    reg.updateScanRoot(root, { lastScanAt: nowIso });
  }

  // list() freshly stamps missingSince, so vanished registered dirs under the
  // scanned roots are counted (never pruned — that is remove()'s job).
  const missing = reg
    .list()
    .filter((e) => e.missingSince !== null && roots.some((r) => isUnder(r, e.dir))).length;
  lines.push(
    `scan: ${added} added, ${refreshed} refreshed, ${missing} missing (${roots.length} root(s))`,
  );
  lines.push(...disabledNote(reg));
  return { lines, exitCode: 0 };
}

async function harnessPreflight(
  reg: HangarRegistry,
  argv: readonly string[],
  opts: HarnessCommandOptions,
): Promise<HarnessCommandResult> {
  const args = parseVerbArgs("preflight", argv, CLI_FAMILY.sub.preflight.flags);
  const key = requirePositional("preflight", args, 0, "<dir|hrn_id>");
  const entry = reg.get(key);
  let dir: string;
  let label: string;
  if (entry !== undefined) {
    dir = entry.dir;
    label = entry.specName;
  } else {
    // An unregistered directory is still preflightable — the checks read the
    // disk, not the registry.
    const asDir = resolve(key);
    if (!existsSync(asDir) || !statSync(asDir).isDirectory()) {
      throw new Error(`no registered harness (or directory) matches "${key}"`);
    }
    dir = asDir;
    label = asDir;
  }
  // The MERGED spawn env, not `process.env` — the harness `.env` chain (and
  // any shared fleet file it declares) UNDER the process env, which is the
  // record a spawn from this directory really receives. Checking anything
  // else is how "passed preflight, died on a missing key" happens, inverted:
  // this verb used to report a missing credential that `.env` supplies.
  const spawnEnv = buildSpawnEnv({ harnessRoot: dir, processEnv: opts.env ?? process.env });
  const report = await preflightHarness(dir, {
    env: spawnEnv.env,
    envFiles: spawnEnv.envFileRefs,
    // The same disclosures the supervisor's gate makes, so reading this verb
    // and reading a refused start tell you the same things about a harness.
    hooks: harnessHookDisclosures(dir),
  });
  const exitCode: 0 | 1 = report.ok ? 0 : 1;
  if (boolFlag(args, "json")) {
    const { dropped: droppedEnv, loaderFileUnread } = spawnEnv;
    return { lines: jsonLines({ ...report, droppedEnv, loaderFileUnread }), exitCode };
  }
  const lines: string[] = [`preflight ${label} (${dir}):`, ""];
  if (spawnEnv.dropped.length > 0) {
    lines.push(`ⓘ ${droppedEnvLine(spawnEnv.dropped, spawnEnv.loaderFileUnread)}`);
  }
  for (const item of report.items) {
    const mark = item.level === "blocking" ? "✗" : item.level === "warn" ? "⚠" : "✓";
    lines.push(`${mark} ${item.message}`);
    if (item.level !== "info" && item.remediation !== undefined) {
      lines.push(`    fix: ${item.remediation}`);
    }
  }
  lines.push("");
  lines.push(
    report.ok
      ? `${report.items.length} check(s), no blocking findings — the harness should boot`
      : `${report.items.length} check(s), ${report.blocking.length} blocking — fix the ✗ items before spawning`,
  );
  return { lines, exitCode };
}

// ---------------------------------------------------------------------------
// capabilities
// ---------------------------------------------------------------------------

/** Each feature once, in the order first declared. */
function uniqueFeatures(
  features: HarnessFeatureSupport["features"],
): HarnessFeatureSupport["features"] {
  const seen = new Set<string>();
  return features.filter((f) => {
    if (seen.has(f.feature)) return false;
    seen.add(f.feature);
    return true;
  });
}

/**
 * The three-line answer: what takes effect, what is not used and why, what
 * needs a recompile; and a fourth, only when some setting's effect is not
 * recorded, naming it. A build that cannot be read prints its note, and the
 * command that answers it when one does.
 */
function capabilityLines(name: string, support: HarnessFeatureSupport): string[] {
  const built =
    support.compiledWith !== undefined
      ? `built with crewhaus ${support.compiledWith}`
      : "no build yet";
  const lines = [`${name} (${support.shape}) · ${built}`];
  if (support.basis === "unknown") {
    lines.push(`  ${support.note ?? "Recompile to check which settings take effect."}`);
    if (support.verb !== undefined) lines.push(`  run: ${support.verb}`);
    return lines;
  }
  const features = uniqueFeatures(support.features);
  const pick = (statuses: readonly string[]) => features.filter((f) => statuses.includes(f.status));
  const effect = pick(["wired", "degraded", "authoring"]).map((f) => f.feature);
  const unused = pick(["unwired", "rejected"]);
  const recompile = pick(["recompile"]).map((f) => f.feature);
  const unknown = pick(["unknown"]);
  lines.push(`  Takes effect:   ${effect.length > 0 ? effect.join(", ") : "—"}`);
  if (unused.length === 0) {
    lines.push("  Not used here:  —");
  } else {
    unused.forEach((f, i) => {
      const why = f.reason !== undefined ? ` — ${f.reason}` : "";
      lines.push(`  ${i === 0 ? "Not used here:  " : "                "}${f.feature}${why}`);
    });
  }
  lines.push(`  Recompile for:  ${recompile.length > 0 ? recompile.join(", ") : "—"}`);
  unknown.forEach((f, i) => {
    const why = f.reason !== undefined ? ` — ${f.reason}` : "";
    lines.push(`  ${i === 0 ? "Not checked:    " : "                "}${f.feature}${why}`);
  });
  return lines;
}

/**
 * `crewhaus harness capabilities [<dir|hrn_id>] [--json] [--shape <shape>]` —
 * what a harness's declared settings do on its shape, read from the support
 * manifest and the version its bundle was compiled with. Reads the spec and
 * the bundle's stamp, and writes nothing.
 */
function harnessCapabilities(reg: HangarRegistry, argv: readonly string[]): HarnessCommandResult {
  const args = parseVerbArgs("capabilities", argv, CLI_FAMILY.sub.capabilities.flags);
  const json = boolFlag(args, "json");
  const shape = strFlag(args, "shape");
  if (shape !== undefined) {
    if (!SUPPORT_MANIFEST.shapes.includes(shape)) {
      return {
        lines: [
          `harness capabilities: unknown shape "${shape}" (expected: ${SUPPORT_MANIFEST.shapes.join(", ")})`,
        ],
        exitCode: 2,
      };
    }
    const cells = shapeCells(shape);
    if (json) {
      return {
        lines: jsonLines({
          schema: 1,
          shape,
          generatedBy: SUPPORT_MANIFEST.generatedBy,
          features: cells.map(({ feature, cell }) => ({ feature, ...cell })),
        }),
        exitCode: 0,
      };
    }
    const width = Math.max(...cells.map((c) => c.feature.length));
    return {
      lines: [
        `${shape} harnesses (crewhaus ${SUPPORT_MANIFEST.generatedBy}):`,
        ...cells.map(
          ({ feature, cell }) =>
            `  ${feature.padEnd(width)}  ${cell.status}${cell.reason !== undefined && cell.status !== "rejected" ? ` — ${cell.reason}` : ""}`,
        ),
      ],
      exitCode: 0,
    };
  }
  const key = args.positional[0];
  const entry = key !== undefined ? reg.get(key) : undefined;
  const dir = entry !== undefined ? entry.dir : resolve(key ?? ".");
  const specPath = join(dir, HARNESS_SPEC_FILENAME);
  if (!existsSync(specPath)) {
    throw new Error(
      `harness capabilities: no ${HARNESS_SPEC_FILENAME} in ${dir}${key === undefined ? " (pass a harness directory or hrn_ id)" : ""}`,
    );
  }
  let spec: unknown;
  try {
    spec = parseYaml(readFileSync(specPath, "utf8"));
  } catch (err) {
    throw new Error(`harness capabilities: ${specPath} is not valid YAML (${yamlFaultWords(err)})`);
  }
  const record = (spec ?? {}) as { readonly name?: unknown; readonly target?: unknown };
  const target = typeof record.target === "string" ? record.target : (entry?.target ?? "unknown");
  const location = resolveBundle(dir, target);
  const compiledWith =
    location !== undefined ? readBundleStamp(location.bundleDir)?.compiledWith : undefined;
  const support = featureSupport({
    shape: target,
    declared: declaredFeatures(spec),
    ...(compiledWith !== undefined ? { compiledWith } : {}),
  });
  if (json) return { lines: jsonLines(support), exitCode: 0 };
  const name = typeof record.name === "string" ? record.name : (entry?.specName ?? dir);
  return { lines: capabilityLines(name, support), exitCode: 0 };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** Run `crewhaus harness <verb> …`. Bad arguments throw plain `Error`s (the
 *  entry file routes them through `die()`); everything else returns lines +
 *  an exit code. */
export async function runHarnessCommand(
  argv: readonly string[],
  opts: HarnessCommandOptions = {},
): Promise<HarnessCommandResult> {
  const verb = argv[0] ?? "";
  const rest = argv.slice(1);
  // `harness <verb> --help` answers before the registry is opened, so asking
  // how a verb works never touches a file.
  if (
    verb === "" ||
    verb === "--help" ||
    verb === "-h" ||
    rest.includes("--help") ||
    rest.includes("-h")
  ) {
    return { lines: HARNESS_USAGE_LINES, exitCode: 0 };
  }
  const warnings: string[] = [];
  const reg = openRegistry(opts, (message) => warnings.push(message));
  // A verb that registers a harness says what the registry had to say of it.
  const registered = (out: HarnessCommandResult): HarnessCommandResult => ({
    ...out,
    lines: [...out.lines, ...warnings.map((message) => `⚠ ${message}`)],
  });
  switch (verb) {
    case "list":
      return harnessList(reg, rest);
    case "show":
      return await harnessShow(reg, rest);
    case "add":
      return registered(harnessAdd(reg, rest));
    case "remove":
      return harnessRemove(reg, rest);
    case "relocate":
      return harnessRelocate(reg, rest);
    case "group":
      return harnessGroup(reg, rest);
    case "tag":
      return harnessTag(reg, rest);
    case "pin":
      return harnessPin(reg, rest);
    case "scan":
      return registered(harnessScan(reg, rest, opts));
    case "preflight":
      return await harnessPreflight(reg, rest, opts);
    case "adopt":
      return registered(await harnessAdopt(reg, rest, opts));
    case "fork":
      return registered(harnessFork(reg, rest));
    case "capabilities":
      return harnessCapabilities(reg, rest);
    default:
      throw new Error(
        `unknown harness verb "${verb}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
      );
  }
}
