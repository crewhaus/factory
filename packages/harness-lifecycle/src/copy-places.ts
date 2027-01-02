/**
 * What a copy of a state directory may keep once a conversation in it used a person's profile,
 * or that can't be told: a place whose files go through a filter, and a place that is kept
 * whole: places a person, a verb or Home writes. In a filtered place that is decided file by
 * file, at any depth. Any other place, one nobody thought of among them, is on neither list and is left out whole and named.
 * A lock and what a system leaves beside a store's files or the session logs are left out too,
 * and not named: a copy needs none. A place that is kept whole keeps its own. The copies that
 * rehearsals run in are on neither list either: no copy keeps any of them, so nothing there is
 * decided about. A harness without such a conversation is never asked.
 */
import { type Dirent, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { SESSION_ID_PATTERN } from "@crewhaus/control-contract";
import {
  REHEARSAL_COPIES_DIR,
  isGone,
  isLeftBehind,
  isSessionFileName,
} from "@crewhaus/control-records";
import { entryAt, realDirChain, within } from "./state-directory";

/**
 * The folders whose entries are each decided by name: the state directory itself and every
 * customer's (`tenants/<customer>`), which share a list, `run`, `run/control` and the work
 * items' records.
 */
type Level = "state" | "run" | "control" | "work";

/** The places a filter goes through, by the folder they are in. */
const FILTERED: Readonly<Record<Level, readonly string[]>> = {
  state: [
    // Each conversation's files go by its id.
    "sessions",
    "sessions-index",
    "proofs",
    "tool-results",
    // The stores, item by item (`leaveOutConversations` of `@crewhaus/knowledge-index/erasure`).
    "memories",
    "wiki",
    "state",
    "trash",
    // Record files, line by line.
    "feedback",
    "review",
    // One folder an incident.
    "incidents",
    // What was printed while conversations ran: whole.
    "logs",
  ],
  // What was printed while conversations ran, and what rehearsals showed: whole.
  run: ["logs", "rehearsals"],
  control: ["inputs", "people"],
  // An item's words, and its branch's name, which may have some of its title.
  work: ["items", "workspaces", "publish"],
};

const PLACE_OF: Readonly<Record<Level, string>> = {
  state: "",
  run: "run",
  control: "run/control",
  work: "run/control/work",
};

/**
 * The places a filter goes through, relative to the state directory: where to look by hand in
 * a copy that could not be filtered.
 *
 * First consumer: `crewhaus retire`.
 */
export const COPY_FILTERED_PLACES: readonly string[] = [
  ...(Object.keys(FILTERED) as Level[]).flatMap((level) =>
    FILTERED[level].map((name) => within(PLACE_OF[level], name)),
  ),
  "tenants",
];

/**
 * The places that are kept whole, but for what a filter takes out by the line, by the folder
 * they are in. Each with what is in it and who writes it: a person, a verb, Home or the harness
 * itself. No file tool of a conversation that used a profile does: permission-engine keeps those
 * out of the whole state directory but for its worktrees (`notesKeptOut`).
 */
const WORDLESS: Readonly<Record<Level, Readonly<Record<string, string>>>> = {
  state: {
    // A rule made from a conversation's call names that call: `./copy-calls` takes those out.
    "settings.json": "settings, and calls a person allowed",
    "settings.local.json": "settings a person writes",
    "hooks.json": "settings",
    "retention.json": "settings",
    "knowledge.json": "settings",
    "pii-policy.json": "settings",
    "environments.json": "settings",
    "deployments.json": "settings",
    approvals: "who released which version, and what they said of it",
    "identity.json": "the harness's own id",
    "harness.json": "the harness's own id",
    "meta.json": "version numbers",
    // That floor keeps a tool of such a conversation from pinning a spec here, and
    // `callerLeftOut` from pinning one in a registry kept elsewhere.
    specs: "specs a person or a verb registered",
    prompts: "prompts a person or a verb wrote",
    graders: "graders a person wrote",
    skills: "skills a person or a verb wrote",
    commands: "commands a person wrote",
    "sub-agents": "sub-agent definitions a person wrote",
    plugins: "plugins a person or a verb installed",
    "plugin-registry.json": "which plugins a verb installed",
    "plugin-trust": "which plugins a person trusts",
    mcp: "settings of servers, which a person or a verb wrote",
    secrets: "keys and tokens a person or a verb saved",
    pricing: "prices a person or a verb wrote",
    slo: "limits and a gate",
    "scope-audit": "tool scopes",
    "security-corpus": "work of a learning verb",
    metrics: "numbers of each session",
    routing: "numbers of each model, and why a person froze the choice",
    experiments: "which arm a session had, and numbers",
    "prompt-cache": "times",
    dream: "times, counts and ids of tool calls",
    "imessage-cursor.json": "a position",
    "dedup.sqlite": "ids of deliveries",
    "dedup.sqlite-wal": "ids of deliveries",
    "dedup.sqlite-shm": "ids of deliveries",
    // The reasons a conversation that used a profile gave are sealed under a key an erasure
    // destroys (`@crewhaus/audit-log`).
    audit: "decisions, with such a conversation's reasons sealed",
    compliance: "evidence taken from the audit log",
    advisor: "what a person decided about advice, in their own words",
    // Work of the learning verbs, which leave these conversations out.
    advice: "work of a learning verb",
    datasets: "samples a person gave, or of verbs and tools that leave these conversations out",
    evals: "runs over datasets",
    distilled: "work of a learning verb",
    fewshot: "work of a learning verb",
    lessons: "work of a learning verb",
    preferences: "work of a learning verb",
    "judge-calibration.json": "work of a learning verb",
    "judge-calibration-report.json": "work of a learning verb",
    optimize: "work of a learning verb",
    "prompt-optimizer": "work of a learning verb",
    flywheel: "work of a learning verb",
    proposals: "work of a learning verb",
    "model-plan": "work of a learning verb",
    "models-propose": "work of a learning verb",
    watchme: "work of a learning verb",
  },
  run: {
    "control-token": "a run token",
    "gateway-jwt-secret": "a run token",
    "mcp-token": "a run token",
    "control-heartbeat.json": "a time",
    "daemon.json": "the daemon's process",
    "supervision.json": "restarts",
    "hooks.json": "settings",
    // A question one was started with is a conversation's: `./copy-calls` takes it out.
    "runs.jsonl": "what was started, how and when",
    "pruned.jsonl": "ids and times",
    "dedup.sqlite": "ids of deliveries",
    "dedup.sqlite-wal": "ids of deliveries",
    "dedup.sqlite-shm": "ids of deliveries",
    artifacts: "builds, each as a compile made it",
    stage: "a build that a compile is making",
    knowledge: "ids, digests and counts",
    // A draft that a run left goes (`./copy-calls`): it doesn't say which conversation it was.
    spec: "a spec's revisions, which surfaces it opens, and a person's drafts of it",
  },
  control: {
    runs: "the run ledger: ids, states and times",
    commands: "receipts: ids, digests and states, never an argument",
    // A request for a standing rule names the call it was made from, and so do the rule and the
    // claims that repeat either: `./copy-calls` takes out those of such a conversation.
    decisions: "ids and codes, and calls a person was asked to allow",
    attention: "ids, closed codes and times",
    claims: "ids, codes and the rows they decided",
    keys: "keys",
    leases: "a process and a time",
    budget: "numbers",
    "budget-state.json": "numbers",
    "usage.json": "numbers",
    "operator.json": "settings",
    "approvers.json": "who may decide",
    "deployments.jsonl": "versions",
    "rehearsals.jsonl": "ids, digests, codes and numbers",
    "harness.json": "the harness's own id",
    "id-map.jsonl": "ids",
    "standing-rules.jsonl": "calls a person allowed",
    "delegations.jsonl": "terms an owner agreed to: names, counts and flags",
    "delegation-log": "ids, codes and what a gate answered",
    "agreement-revisions.jsonl": "ids and versions",
    "connections.json": "names of connections",
    "link-requests.jsonl": "ids",
    "changes.jsonl": "ids and states of proposed changes",
    "review.jsonl": "ids",
    quality: "ids, digests and times of criteria",
  },
  work: {
    "bindings.json": "repositories",
    "outcomes-cache.json": "ids and codes",
    outcomes: "ids and codes",
    "watermark.json": "a number",
  },
};

/**
 * The places of the state directory itself that are kept whole.
 *
 * First consumer: the test that no file tool of a conversation that used a profile writes one.
 */
export const COPY_WORDLESS_PLACES: readonly string[] = Object.keys(WORDLESS.state);

/**
 * What a filter opens and reads in a folder: files and folders by name. Any other entry, a
 * link among them, is out of its reach, whoever put it there.
 */
type Reach = {
  readonly files?: RegExp;
  readonly folders?: readonly (readonly [RegExp, Reach])[];
};

const SPEC = /^(?!\.+$)[a-zA-Z0-9_\-.]+$/;
const SLUG = "[a-z0-9][a-z0-9-]{0,127}";

/** One scope of working state: a spec's own files, or one conversation's. */
const SCOPE_FILES = /^(?:focus\.md|goals\.yaml|handoff\.md|thredz-goals\.json|writers\.jsonl)$/;
const PLANS = [/^plans$/, { files: /^plan-\d{4}-.*\.md$/ }] as const;
const WORKING_STATE: Reach = {
  folders: [
    [
      SPEC,
      {
        files: SCOPE_FILES,
        folders: [
          PLANS,
          [
            /^sessions$/,
            {
              folders: [
                [new RegExp(`^${SESSION_ID_PATTERN}$`), { files: SCOPE_FILES, folders: [PLANS] }],
              ],
            },
          ],
        ],
      },
    ],
  ],
};

/** What the filter of a place reads in it, where that is not everything, by the place's name. */
const REACHED: Readonly<Record<string, Reach>> = {
  memories: {
    files: /^[a-zA-Z0-9_\-.]+\.jsonl$/,
    folders: [[/^archive$/, { folders: [[SPEC, { files: /^\d{6}\.jsonl$/ }]] }]],
  },
  wiki: {
    folders: [
      [
        SPEC,
        {
          files: /^index\.json$/,
          folders: [
            [/^articles$/, { files: new RegExp(`^${SLUG}\\.md$`) }],
            [/^versions$/, { folders: [[new RegExp(`^${SLUG}$`), { files: /^[1-9]\d*\.md$/ }]] }],
          ],
        },
      ],
    ],
  },
  state: WORKING_STATE,
  // A snapshot holds what was cleared, under the path it had. Beside them is which command put
  // one back, and when.
  trash: {
    files: /^restored\.jsonl$/,
    folders: [
      [/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:-\d+)?$/, { folders: [[/^state$/, WORKING_STATE]] }],
    ],
  },
  // The janitor's own times and counts lie beside the ratings.
  feedback: {
    files: /\.jsonl$|^\.distill-state\.json$/,
    folders: [[/^joins$/, { files: /\.jsonl$/ }]],
  },
  review: { files: /\.jsonl$/ },
  // Each revision of an item, by its number.
  items: { folders: [[/./, { files: /^\d+\.json$/ }]] },
  workspaces: { files: /^(?:\d{6}\.jsonl|watermark\.json)$/ },
  publish: { files: /^(?:\d{6}\.jsonl|watermark\.json)$/ },
};

/**
 * One segment of a ledger. Where it is a file of a level it is the work log's: ids and codes,
 * and the one code a run words itself goes through the filter.
 */
const SEGMENT = /^\d{6}\.jsonl$/;

/** Whether `name` in a folder of this level is a place that is kept whole. */
function isWordless(level: Level, name: string): boolean {
  const known = WORDLESS[level];
  return (
    Object.hasOwn(known, name) ||
    // What a verb set aside before it wrote the file again: the same writers, and the same words.
    (name.endsWith(".json.bak") && Object.hasOwn(known, name.slice(0, -".bak".length))) ||
    (level === "work" && SEGMENT.test(name))
  );
}

/** The level a folder is, when its entries are decided by name. */
function levelOf(rel: string): Level | undefined {
  for (const level of Object.keys(PLACE_OF) as Level[]) if (PLACE_OF[level] === rel) return level;
  return /^tenants\/[^/]+$/.test(rel) ? "state" : undefined;
}

/** The list a path of a state directory is on. */
type Listed =
  /** A folder whose entries are each decided by name. */
  | { readonly as: "level"; readonly level: Level | "tenants" }
  /** In a filtered place, or that place itself (`whole`). */
  | { readonly as: "filtered"; readonly place: string; readonly whole: boolean }
  | { readonly as: "wordless"; readonly whole: boolean }
  | { readonly as: "sessions" }
  | { readonly as: "neither" };

/** The folders whose place is in the state directory's own shape: a link there is a whole level. */
const structureAt = (rel: string): Level | "tenants" | undefined =>
  rel === "tenants" ? "tenants" : levelOf(rel);

/** Which list `rel` is on, by its path alone; `folders` are those that hold session files. */
function listedAs(rel: string, folders: ReadonlySet<string>): Listed {
  const cut = rel.lastIndexOf("/");
  const over = cut < 0 ? "" : rel.slice(0, cut);
  if (folders.has(rel) || (folders.has(over) && isSessionFileName(rel.slice(cut + 1)))) {
    return { as: "sessions" };
  }
  const structure = structureAt(rel);
  if (structure !== undefined) return { as: "level", level: structure };
  const parts = rel.split("/");
  for (let depth = 0; depth < parts.length; depth += 1) {
    const level = levelOf(parts.slice(0, depth).join("/"));
    const name = parts[depth] as string;
    if (level === undefined) continue;
    const whole = depth === parts.length - 1;
    if (isWordless(level, name)) return { as: "wordless", whole };
    if (FILTERED[level].includes(name)) return { as: "filtered", place: name, whole };
  }
  return { as: "neither" };
}

/** What a link at `rel` leads to, relative to the directory; `undefined` for out of it, or nowhere. */
function targetOf(stateDir: string, rel: string): string | undefined {
  try {
    const at = relative(realpathSync(stateDir), realpathSync(join(stateDir, rel)));
    const out = at === "" || at === ".." || /^\.\.[\\/]/.test(at) || isAbsolute(at);
    return out ? undefined : at.split("\\").join("/");
  } catch {
    return undefined;
  }
}

/** What a copy leaves out of a state directory by the two lists, sorted. */
export type OutOfPlace = {
  /** The places on neither list. */
  readonly unplaced: readonly string[];
  /** Locks, and what a system leaves, where a file goes by its own name: no place of anything. */
  readonly leftBehind: readonly string[];
};

/**
 * The places of a state directory that are on neither list: nothing here filters
 * them, and they are none that is kept whole. In a filtered place each
 * file the filter does not read is one, and a folder with nothing it reads is one whole.
 *
 * A link counts as what it leads to. In the place of something that is filtered it has to lead
 * to a place that goes through the same filter, and anywhere else to a place on a list; what
 * it leads to otherwise is one of these places with it, since whoever writes through the link
 * writes there. `folders` are control-records' `sessionFoldersWithin`'s. Reads only.
 */
export function outOfPlaceIn(stateDir: string, folders: readonly string[]): OutOfPlace {
  const out = new Set<string>();
  const leftBehind: string[] = [];
  const own = new Set(folders);
  /** Decide a link that is not in the place of something that is kept whole. */
  const judgeLink = (rel: string): void => {
    const target = targetOf(stateDir, rel);
    const here = listedAs(rel, own);
    const at: Listed = target === undefined ? { as: "neither" } : listedAs(target, own);
    const alike = here.as === "filtered" && at.as === "filtered" && here.place === at.place;
    const forLogs =
      here.as === "sessions" || (here.as === "filtered" && /^sessions/.test(here.place));
    const structure = structureAt(rel);
    if (structure !== undefined) {
      if (at.as === "level" && at.level === structure) return;
    } else if (forLogs) {
      if (at.as === "sessions" || (alike && at.whole)) return;
    } else if (here.as === "filtered") {
      if (here.whole && alike && at.whole) return;
    } else if (at.as === "sessions" || at.as === "level" || (at.as !== "neither" && at.whole)) {
      return;
    }
    out.add(rel);
    // What a level or the same filter holds is decided there, each entry by its name.
    if (target !== undefined && at.as !== "level" && !alike) out.add(target);
  };
  const entriesOf = (folder: string): readonly Dirent[] => {
    try {
      return readdirSync(join(stateDir, folder), { withFileTypes: true });
    } catch (cause) {
      if (!isGone(cause)) out.add(folder);
      return [];
    }
  };
  /** Name each link below a folder whose entries go by a name of their own. */
  const linksBelow = (folder: string): void => {
    for (const entry of entriesOf(folder)) {
      const rel = within(folder, entry.name);
      if (entry.isDirectory()) linksBelow(rel);
      else if (entry.isSymbolicLink()) judgeLink(rel);
    }
  };
  /**
   * Name what a filter does not read in the folder at `rel`; a folder in the place whole, when
   * it reads nothing there. Answers whether it reads anything.
   */
  const reach = (rel: string, reached: Reach, isPlace = true): boolean => {
    const missed: string[] = [];
    let read = false;
    for (const entry of entriesOf(rel)) {
      const { name } = entry;
      const at = within(rel, name);
      const next = reached.folders?.find(([named]) => named.test(name))?.[1];
      if (entry.isDirectory() && next !== undefined) read = reach(at, next, false) || read;
      else if (entry.isFile() && isLeftBehind(name)) leftBehind.push(at);
      else if (entry.isFile() && reached.files?.test(name) === true) read = true;
      else {
        missed.push(at);
        if (entry.isSymbolicLink()) judgeLink(at);
      }
    }
    if (!isPlace && !read && missed.length > 0) out.add(rel);
    else for (const at of missed) out.add(at);
    return read;
  };
  /** Whether what is at `rel` is accounted for, its entries judged in their turn. */
  const placed = (rel: string, entry: Dirent, folder: string, level: Level | undefined) => {
    const { name } = entry;
    if (rel === REHEARSAL_COPIES_DIR) return true;
    if (level !== undefined && isWordless(level, name)) return true;
    if (entry.isSymbolicLink()) {
      judgeLink(rel);
      return true;
    }
    if (own.has(folder) && isSessionFileName(name)) return true;
    if (entry.isFile() && isLeftBehind(name)) {
      leftBehind.push(rel);
      return true;
    }
    if (!entry.isDirectory()) return false;
    if (structureAt(rel) !== undefined) {
      judge(rel);
      return true;
    }
    const holdsSessions = name === "sessions" || name === "sessions-index" || own.has(rel);
    if (level !== undefined && FILTERED[level].includes(name) && !holdsSessions) {
      const reached = REACHED[name];
      if (reached === undefined) linksBelow(rel);
      else reach(rel, reached);
      return true;
    }
    if (!holdsSessions && !folders.some((each) => each.startsWith(`${rel}/`))) return false;
    judge(rel);
    return true;
  };
  const judge = (folder: string): void => {
    const level = levelOf(folder);
    for (const entry of entriesOf(folder)) {
      const rel = within(folder, entry.name);
      if (!placed(rel, entry, folder, level)) out.add(rel);
    }
  };
  judge("");
  // What is in a folder that is named is named with it.
  const unplaced = [...out].filter((rel) => !isBelowOne(rel, out)).sort();
  return { unplaced, leftBehind: leftBehind.sort() };
}

/** Whether a folder over `rel` is one of `named`. */
function isBelowOne(rel: string, named: ReadonlySet<string>): boolean {
  for (let cut = rel.lastIndexOf("/"); cut > 0; cut = rel.lastIndexOf("/", cut - 1)) {
    if (named.has(rel.slice(0, cut))) return true;
  }
  return false;
}

/**
 * Where a state directory keeps its own stores and each customer's, each as what stands
 * before a folder's name: `""`, and `tenants/<customer>/`. A link is not one.
 */
export function storeBases(stateDir: string): readonly string[] {
  if (!realDirChain(stateDir, "tenants")) return [""];
  try {
    const customers = readdirSync(join(stateDir, "tenants"))
      .filter((name) => entryAt(join(stateDir, "tenants", name))?.isDirectory() === true)
      .map((name) => `tenants/${name}/`);
    return ["", ...customers.sort()];
  } catch {
    return [""];
  }
}
