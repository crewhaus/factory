/**
 * HM-189 — the ⌘K omnibox index.
 *
 * ONE index over the things an operator names out loud: harnesses (by spec
 * name, by directory, by group and tag), sessions, wiki articles, memory
 * facts, dataset and grader names, eval run ids, incidents and approvals —
 * plus ACTIONS, which are proposals the console executes only after an
 * explicit confirm.
 *
 * THREE PROPERTIES, EACH LOAD-BEARING.
 *
 * 1. **It never blocks boot.** Nothing is indexed until the first query
 *    arrives. `createOmniIndex()` allocates a map and returns; the first
 *    `search()` pays for the harnesses it needs and memoizes the result.
 *
 * 2. **It is incremental.** Each harness's entries are cached against a
 *    cheap staleness token (the mtimes of the handful of directories the
 *    index reads). A second query re-walks nothing; a query after a session
 *    lands re-walks one harness.
 *
 * 3. **Reads never mutate.** Sessions are listed by NAME from a directory
 *    scan — never `SessionStore.list()`, whose TTL eviction deletes
 *    transcripts — and every path goes through the per-file containment
 *    helpers. The index opens no transcript and parses no JSONL body: it
 *    indexes names, ids and titles, which is what a jump-to-thing box needs.
 *
 * NAMES ONLY, FROM TWO PLACES. Conversations, articles and facts come from the
 * harness's search index (`@crewhaus/knowledge-index`), matched here by their
 * names, as everything in this box is; `search.query` matches what they say.
 * In a harness that has no index, not yet or because it is retired, conversations
 * and fact files are listed from its folders, and articles are not: an article's
 * name says what it is about, and only the index leaves out those that came from
 * a conversation about a person. The rest (groups, tags, datasets, graders, eval runs, incidents, requests) is listed
 * from the registry and the folders always.
 *
 * WHO IS ASKING ({@link searchHome}). What the caller may not see is left out
 * before anything is ranked or counted, by the rule `search.query` keeps: the
 * lists below are shared by every caller, so none of them is an answer itself.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { APPROVAL_TTL_MS, emptyModel, harnessAttention, refreshModel } from "@crewhaus/attention";
import { parseKnowledgeId } from "@crewhaus/control-contract/knowledge";
import type { ApproverRead } from "@crewhaus/control-records";
import { harnessEnvFacts } from "@crewhaus/harness-supervisor";
import { type SearchDoc, search as searchKnowledge } from "@crewhaus/knowledge-index";
import type { RequestAccess } from "./access";
import { APPROVALS_FILENAME } from "./approvals";
import { MAX_JSONL_LINES, SAFE_SEGMENT_RE, SESSION_JSON_RE } from "./constants";
import { readJsonlCapped } from "./jsonl";
import { MENU_ACTION_PROVIDERS } from "./menu/actions";
import { resolveInside } from "./safety";
import { searchGate } from "./search-gate";
import { registerHomeSearchProviders } from "./search-providers";
import { reachableSessionRoot } from "./sessions";
import { runEntryOf } from "./v1/quality-fields";

/** What an omnibox row IS — the kind drives its icon and its deep link. */
export const OMNI_KINDS = [
  "harness",
  "group",
  "tag",
  "session",
  "wiki",
  "fact",
  "dataset",
  "grader",
  "eval-run",
  "incident",
  "approval",
  "action",
] as const;
export type OmniKind = (typeof OMNI_KINDS)[number];

export type OmniEntry = {
  readonly kind: OmniKind;
  /** Stable within a kind (a harness id, a slug, a run id, an action id). */
  readonly id: string;
  /** The text matched against and shown as the row title. */
  readonly title: string;
  /** Secondary line — never matched against, so a long path cannot outrank
   *  a real title. */
  readonly subtitle: string;
  /** Console hash route (`#/h/<id>/work/sessions/<sess>`). */
  readonly href: string;
  readonly harnessId: string | null;
  /** Where the entry comes from: the harness's name, or "Home". */
  readonly source: string;
  /** When this entry's harness was indexed (ISO time). */
  readonly indexedAt: string;
  /**
   * A harness's owner, by display name, added when a search answers and never kept in
   * the index: the index does not follow Home's access records. Absent when none.
   */
  readonly owner?: string;
};

/**
 * An action the omnibox can PROPOSE. It is never executed by the search
 * route: the console renders it, the operator confirms, and the console
 * then calls the ordinary route — so an action inherits every guard,
 * every read-only refusal and every audit trail the button beside it has.
 */
export type OmniControl = {
  readonly id: string;
  readonly label: string;
  /**
   * The `routes.js` map entry the console must call after the confirm.
   *
   * Named `route`, NOT `routeKey`: `maskDeep` redacts by key NAME and its
   * camel-case `…Key` rule would turn this field into `"[redacted]"` in
   * every response, silently. Naming around the matcher is the convention
   * (see `mask.ts`); widening it is not.
   */
  readonly route: string;
  /**
   * A versioned-API operation the console runs in place of `route`, through the same
   * receipted request as the button beside it. Absent for a `route` action.
   */
  readonly operation?: string;
  readonly params: Readonly<Record<string, string>>;
  /** The exact command that does the same thing in a terminal. */
  readonly cliTwin: string;
  /** Always true. Present so a client cannot treat any action as immediate. */
  readonly confirm: true;
};

/**
 * The menu's last row, for someone who may ask Home's assistant: it opens the assistant
 * with these words in its field, about the object the page shows, and sends nothing. It is
 * the one row that needs no confirmation, since it changes nothing and asks nothing.
 */
export type OmniAsk = {
  readonly id: "ask";
  readonly label: string;
  readonly route: "assistant.ask";
  readonly operation: "assistant.ask";
  readonly params: Readonly<Record<string, never>>;
  /** No command: the question is not asked yet. */
  readonly cliTwin: null;
  readonly confirm: false;
};

export type OmniAction = OmniControl | OmniAsk;

export type OmniResults = {
  readonly query: string;
  readonly entries: readonly OmniEntry[];
  readonly actions: readonly OmniAction[];
  /** Harnesses whose entries were built for this query (the lazy cost). */
  readonly indexed: number;
  /** Entries currently held for the harnesses searched. */
  readonly size: number;
};

/** Per-harness caps — one busy harness must not own the whole result list. */
export const MAX_SESSIONS_INDEXED = 200;
export const MAX_ENTRIES_PER_HARNESS = 600;
/** Default result cap. */
export const OMNI_LIMIT = 20;

// ---------------------------------------------------------------------------
// Scoring (pure)
// ---------------------------------------------------------------------------

/**
 * Score `title` against `query`. Higher is better; 0 means "no match".
 *
 *   exact           1000
 *   prefix           600 (+ a length bonus, so "cli" beats "cli-extended")
 *   word-start       400
 *   substring        200
 *   subsequence      100 (fuzzy — every query char in order)
 *
 * Case-insensitive throughout. Deliberately simple and total: a ranking an
 * operator cannot predict is worse than no ranking at all.
 */
export function scoreMatch(title: string, query: string): number {
  const t = title.toLowerCase();
  const q = query.toLowerCase().trim();
  if (q === "") return 0;
  if (t === q) return 1000;
  const shortnessBonus = Math.max(0, 40 - t.length);
  if (t.startsWith(q)) return 600 + shortnessBonus;
  const wordStart = new RegExp(`(?:^|[\\s/_.:-])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
  if (wordStart.test(t)) return 400 + shortnessBonus;
  if (t.includes(q)) return 200 + shortnessBonus;
  // Subsequence: cheap fuzzy, last resort.
  let i = 0;
  for (const ch of t) {
    if (ch === q[i]) i += 1;
    if (i === q.length) return 100;
  }
  return 0;
}

/** An entry as it is held here, with what is never served: it is stripped from every answer. */
type HeldEntry = OmniEntry & {
  /** Another name it is found by, such as a named conversation's id. */
  readonly also?: string;
  /** The decision a request's item is about, by which a caller may be shown it. */
  readonly decision?: string;
};

const scoreOf = ({ title, also }: HeldEntry, query: string): number =>
  Math.max(scoreMatch(title, query), also === undefined ? 0 : scoreMatch(also, query));

const served = ({ also: _also, decision: _decision, ...entry }: HeldEntry): OmniEntry => entry;

/** Rank entries for a query, best first, ties broken by kind order then
 *  title so results never reshuffle between identical queries. */
export function rankEntries(
  entries: readonly HeldEntry[],
  query: string,
  limit: number = OMNI_LIMIT,
): readonly OmniEntry[] {
  const kindOrder = new Map(OMNI_KINDS.map((k, i) => [k, i]));
  return entries
    .map((entry) => ({ entry, score: scoreOf(entry, query) }))
    .filter((row) => row.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (kindOrder.get(a.entry.kind) ?? 99) - (kindOrder.get(b.entry.kind) ?? 99) ||
        a.entry.title.localeCompare(b.entry.title),
    )
    .slice(0, limit)
    .map((row) => served(row.entry));
}

// ---------------------------------------------------------------------------
// Actions (pure)
// ---------------------------------------------------------------------------

/**
 * Verb → the route it maps to, its CLI twin, and how it reads in the list:
 * the providers in `menu/actions`, one per area. Each twin has to run when
 * pasted; `apps/cli/src/cli-twins.test.ts` checks them against the CLI's own
 * verb inventory.
 */
const ACTION_VERBS = MENU_ACTION_PROVIDERS;

/** Every CLI twin the omnibox can propose, for one harness directory —
 *  the surface `apps/cli/src/cli-twins.test.ts` validates against the CLI's
 *  verb inventory. */
export function actionCliTwins(dir: string): readonly string[] {
  return ACTION_VERBS.map((action) => action.cli(dir));
}

export type ActionHarness = {
  readonly id: string;
  readonly specName: string;
  readonly dir: string;
};

/**
 * Propose actions for a query of the form `<verb> <harness>`.
 *
 * Only fires when the query STARTS with a known verb: typing "restart" while
 * looking for a harness called "restart-tests" should not fill the list with
 * things that would restart daemons. The remainder must also match a
 * harness — a bare verb proposes nothing, because "start" with no object is
 * not an instruction.
 */
export function matchActions(
  query: string,
  harnesses: readonly ActionHarness[],
  limit = 5,
  /**
   * Whether the caller holds a provider's permission on a harness. Absent, nobody is known
   * to hold one, so an action that needs a permission is not offered.
   */
  allowed: (permission: string, harness: string) => boolean = () => false,
): readonly OmniControl[] {
  const q = query.trim().toLowerCase();
  const spaceAt = q.indexOf(" ");
  if (spaceAt <= 0) return [];
  const verb = q.slice(0, spaceAt);
  const rest = q.slice(spaceAt + 1).trim();
  if (rest === "") return [];
  const action = ACTION_VERBS.find((a) => a.verb === verb);
  if (action === undefined) return [];
  const { permission } = action;
  return harnesses
    .filter((h) => permission === undefined || allowed(permission, h.id))
    .map((h) => ({ h, score: Math.max(scoreMatch(h.specName, rest), scoreMatch(h.dir, rest)) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.h.specName.localeCompare(b.h.specName))
    .slice(0, limit)
    .map(({ h }) => ({
      id: `${action.verb}:${h.id}`,
      label: action.label(h.specName),
      route: action.route,
      ...(action.operation !== undefined ? { operation: action.operation } : {}),
      params: { id: h.id },
      cliTwin: action.cli(h.dir),
      confirm: true as const,
    }));
}

const askRow = (query: string): OmniAsk => ({
  id: "ask",
  label: `Ask the assistant: “${query}”`,
  route: "assistant.ask",
  operation: "assistant.ask",
  params: {},
  cliTwin: null,
  confirm: false,
});

// ---------------------------------------------------------------------------
// Per-harness entry building (filesystem, capped, containment-checked)
// ---------------------------------------------------------------------------

export type IndexHarness = {
  readonly id: string;
  readonly specName: string;
  readonly dir: string;
  readonly groups: readonly string[];
  readonly tags: readonly string[];
};

/** A console address inside a harness: `#/h/<id>/<section>/<sub>[/…]`. */
const href = (id: string, section: string, sub: string, ...rest: string[]): string =>
  [`#/h/${encodeURIComponent(id)}`, section, sub, ...rest.map((r) => encodeURIComponent(r))].join(
    "/",
  );

/** Where every pending approval is decided: Home's Needs-you page. */
export const APPROVALS_HREF = "#/home/needs-you?kind=permission";

/** The env chain as the inbox fold asks of it: where the sessions folder is. */
const OMNI_FACTS = harnessEnvFacts();

/** A request's state, in the words its menu row says it. */
const ASK_STATE_WORDS: Readonly<Record<string, string>> = {
  open: "waiting for a decision",
  assigned: "waiting for a decision",
  deferred: "deferred",
  resolved: "decided",
  expired: "expired",
  superseded: "replaced by a newer request",
};
/** The states in which a request still waits on a person. */
const isWaiting = (state: string): boolean =>
  state === "open" || state === "assigned" || state === "deferred";
/** The harness list, where groups and tags are browsed. */
export const HARNESSES_HREF = "#/harnesses";

const listSafe = (dir: string | undefined): string[] => {
  if (dir === undefined) return [];
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

const mtimeOf = (path: string | undefined): number => {
  if (path === undefined) return 0;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * The staleness token for one harness: the mtimes of exactly the
 * directories this index reads. Cheap (a handful of stats), and it changes
 * the moment any of them gains a file — which is the only thing that can
 * make the cached entries wrong.
 */
export function harnessIndexToken(dir: string): string {
  const crewhaus = join(dir, ".crewhaus");
  const reach = reachableSessionRoot(dir);
  const sessionRoot = reach.reachable ? reach.root : undefined;
  const parts = [
    mtimeOf(join(dir, "crewhaus.yaml")),
    sessionRoot === undefined ? -1 : mtimeOf(sessionRoot),
    mtimeOf(join(crewhaus, "memories")),
    mtimeOf(join(crewhaus, "datasets")),
    mtimeOf(join(crewhaus, "evals")),
    mtimeOf(join(crewhaus, "incidents")),
    // The approvals log lives beside the sessions, wherever they resolve.
    mtimeOf(sessionRoot === undefined ? undefined : join(sessionRoot, APPROVALS_FILENAME)),
  ];
  return parts.join(":");
}

/** Build one harness's entries. Names, ids and titles only, each saying
 *  where it comes from and when it was read. */
export function buildHarnessEntries(
  harness: IndexHarness,
  nowMs: number = Date.now(),
): readonly HeldEntry[] {
  const { id, dir, specName } = harness;
  const indexedAt = new Date(nowMs).toISOString();
  const out: HeldEntry[] = [];
  const push = (entry: Omit<HeldEntry, "source" | "indexedAt">): void => {
    if (out.length < MAX_ENTRIES_PER_HARNESS) out.push({ ...entry, source: specName, indexedAt });
  };

  push({
    kind: "harness",
    id,
    title: specName,
    subtitle: dir,
    href: `#/h/${encodeURIComponent(id)}`,
    harnessId: id,
  });
  for (const group of harness.groups) {
    push({
      kind: "group",
      id: `${id}:${group}`,
      title: group,
      subtitle: `group · ${specName}`,
      href: HARNESSES_HREF,
      harnessId: id,
    });
  }
  for (const tag of harness.tags) {
    push({
      kind: "tag",
      id: `${id}:${tag}`,
      title: tag,
      subtitle: `tag · ${specName}`,
      href: HARNESSES_HREF,
      harnessId: id,
    });
  }

  // Sessions — a NAME scan of the resolved session root. Never
  // SessionStore.list(): its TTL sweep deletes transcripts, and an index
  // build is a read.
  // Only the harness's own sessions folder: one that is unreachable adds nothing.
  const reach = reachableSessionRoot(dir);
  const sessionRoot = reach.reachable ? reach.root : undefined;
  const sessions = listSafe(
    sessionRoot !== undefined && existsSync(sessionRoot) ? sessionRoot : undefined,
  )
    .filter((n) => SESSION_JSON_RE.test(n))
    .slice(-MAX_SESSIONS_INDEXED);
  for (const name of sessions) {
    const sessionId = name.replace(/\.json$/, "");
    push({
      kind: "session",
      id: sessionId,
      title: sessionId,
      subtitle: `session · ${specName}`,
      href: href(id, "work", "sessions", sessionId),
      harnessId: id,
    });
  }

  // Memory fact FILE names (each file is one spec's fact store).
  const memDir = resolveInside(dir, [".crewhaus", "memories"]);
  for (const name of listSafe(memDir)) {
    if (!name.endsWith(".json") && !name.endsWith(".jsonl")) continue;
    push({
      kind: "fact",
      id: name,
      title: name.replace(/\.(json|jsonl)$/, ""),
      subtitle: `facts · ${specName}`,
      href: href(id, "knowledge", "memory"),
      harnessId: id,
    });
  }

  // Dataset + grader names.
  const dataDir = resolveInside(dir, [".crewhaus", "datasets"]);
  for (const name of listSafe(dataDir)) {
    push({
      kind: "dataset",
      id: name,
      title: name.replace(/\.(jsonl|json)$/, ""),
      subtitle: `dataset · ${specName}`,
      href: href(id, "quality", "datasets"),
      harnessId: id,
    });
  }
  const graderDir = resolveInside(dir, [".crewhaus", "graders"]);
  for (const name of listSafe(graderDir)) {
    push({
      kind: "grader",
      id: name,
      title: name.replace(/\.(ts|js|json)$/, ""),
      subtitle: `grader · ${specName}`,
      href: href(id, "quality", "results"),
      harnessId: id,
    });
  }

  // Eval run ids, from the run index (capped read, torn lines tolerated).
  const evalIndex = resolveInside(dir, [".crewhaus", "evals", "index.jsonl"]);
  if (evalIndex !== undefined && existsSync(evalIndex)) {
    const { objects } = readJsonlCapped(evalIndex, MAX_JSONL_LINES);
    for (const row of objects) {
      const runId = runEntryOf(row)?.runId;
      if (runId === undefined) continue;
      push({
        kind: "eval-run",
        id: runId,
        title: runId,
        subtitle: `eval run · ${specName}`,
        href: href(id, "quality", "results", runId),
        harnessId: id,
      });
    }
  }

  // Incident ids (file names under .crewhaus/incidents, unresolved only).
  const incidentDir = resolveInside(dir, [".crewhaus", "incidents"]);
  for (const name of listSafe(incidentDir)) {
    if (!name.endsWith(".json") || name.endsWith(".resolved.json")) continue;
    push({
      kind: "incident",
      id: name.slice(0, -5),
      title: name.slice(0, -5),
      subtitle: `incident · ${specName}`,
      href: href(id, "setup", "security"),
      harnessId: id,
    });
  }

  // Requests waiting on a person, and the ones decided within their time to live, as the
  // inbox folds them at the contained session root (read-only and capped: never listed
  // through the store, which compacts). Each names its state in words and opens its item.
  const asked = harnessAttention(
    refreshModel(emptyModel(), dir, OMNI_FACTS),
    {
      harness: id,
      dir,
      now: nowMs,
      content: false,
      freshness: { asOf: indexedAt, mode: "direct-fold" },
    },
    { facts: OMNI_FACTS },
  );
  for (const { item } of asked.items) {
    if (item.source.kind !== "approval") continue;
    // A request about people is withheld from search: the index is shared by every caller.
    if (item.sensitivity === "people") continue;
    const settled = item.resolution === undefined ? undefined : Date.parse(item.resolution.at);
    const recent = settled !== undefined && nowMs - settled <= APPROVAL_TTL_MS;
    // A request someone took, or put off, still waits: it is found until it is settled.
    if (!isWaiting(item.state) && !recent) continue;
    const att = item.ref.slice(item.ref.lastIndexOf("/") + 1);
    const tool = item.title.params["tool"];
    push({
      kind: "approval",
      id: att,
      title: typeof tool === "string" && tool !== "" ? tool : att,
      subtitle: `${ASK_STATE_WORDS[item.state] ?? item.state} · ${specName}`,
      href: `#/home/needs-you?item=${att}`,
      harnessId: id,
      decision: item.source.id,
    });
  }

  return out;
}

/**
 * Each harness's owner by display name, read when a search answers: the owner Home decides
 * who may decide by (`approvers`), and the name `nameOn` gives that principal on that
 * harness, which is none unless a live grant there covers them. A harness with no owner,
 * or an owner Home may not name there, has none.
 */
export function harnessOwnerLookup(
  harnesses: readonly {
    readonly id: string;
    readonly dir: string;
    readonly groups: readonly string[];
  }[],
  approvers: (harnessDir: string) => ApproverRead,
  nameOn: (
    principal: unknown,
    harness: { readonly id: string; readonly groups: readonly string[] },
  ) => string | undefined,
): (harnessId: string) => string | undefined {
  const byId = new Map(harnesses.map((h) => [h.id, h] as const));
  const seen = new Map<string, string | undefined>();
  return (harnessId) => {
    if (seen.has(harnessId)) return seen.get(harnessId);
    const harness = byId.get(harnessId);
    let label: string | undefined;
    if (harness !== undefined) {
      try {
        const read = approvers(harness.dir);
        const owner = read.state === "present" ? read.projection.owner : undefined;
        label = nameOn(owner, harness);
      } catch {
        label = undefined;
      }
    }
    seen.set(harnessId, label);
    return label;
  };
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

/** The kinds a harness's search index answers for, when it has one. */
const FROM_INDEX: ReadonlySet<OmniKind> = new Set(["session", "wiki", "fact"]);

/** What a search knows about its caller, beside the index. */
export type OmniSearchOptions = {
  /** A harness's owner, by display name, or `undefined` when none is known. */
  readonly ownerOf?: (harnessId: string) => string | undefined;
  /** Whether the caller holds `permission` on a harness, for the actions it may be offered. */
  readonly allowed?: (permission: string, harness: string) => boolean;
  /** Whether the caller may ask Home's assistant now, and so is offered its row. */
  readonly mayAsk?: boolean;
  /** Whether the caller may be shown an entry at all: asked before it is ranked or counted. */
  readonly shown?: (entry: HeldEntry) => boolean;
  /** What the search index answered, for the harnesses that have one. */
  readonly found?: {
    readonly harnesses: ReadonlySet<string>;
    readonly entries: readonly HeldEntry[];
  };
};

export type OmniIndex = {
  /** Query. Builds only what is stale; returns ranked entries + actions. */
  search(
    query: string,
    harnesses: readonly IndexHarness[],
    limit?: number,
    options?: OmniSearchOptions,
  ): OmniResults;
  /** Cached entry count, for the "built lazily" assertion. */
  size(): number;
  /** Drop a harness's cached entries (used when it is removed). */
  forget(harnessId: string): void;
};

export function createOmniIndex(
  deps: {
    readonly build?: (harness: IndexHarness, nowMs: number) => readonly HeldEntry[];
    readonly token?: (dir: string) => string;
    /** The clock an index build is stamped with (each entry's `indexedAt`). */
    readonly now?: () => number;
  } = {},
): OmniIndex {
  const build = deps.build ?? buildHarnessEntries;
  const token = deps.token ?? harnessIndexToken;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { token: string; entries: readonly HeldEntry[] }>();
  /** The entries held for these harnesses only: a search counts what its caller may see. */
  const heldFor = (
    harnesses: readonly IndexHarness[],
    shown: OmniSearchOptions["shown"],
  ): HeldEntry[] => {
    const all = harnesses.flatMap((harness) => cache.get(harness.id)?.entries ?? []);
    return shown === undefined ? all : all.filter(shown);
  };

  return {
    search: (query, harnesses, limit = OMNI_LIMIT, options = {}) => {
      const { ownerOf, allowed, shown, found, mayAsk } = options;
      const q = typeof query === "string" ? query.trim() : "";
      if (q === "") {
        const size = heldFor(harnesses, shown).length;
        return { query: "", entries: [], actions: [], indexed: 0, size };
      }
      let indexed = 0;
      for (const harness of harnesses) {
        const current = token(harness.dir);
        if (cache.get(harness.id)?.token === current) continue;
        cache.set(harness.id, { token: current, entries: build(harness, now()) });
        indexed += 1;
      }
      const held = heldFor(harnesses, shown);
      const listed =
        found === undefined
          ? held
          : held.filter(
              ({ kind, harnessId }) =>
                !FROM_INDEX.has(kind) || harnessId === null || !found.harnesses.has(harnessId),
            );
      const ranked = rankEntries([...listed, ...(found?.entries ?? [])], q, limit);
      return {
        query: q,
        entries:
          ownerOf === undefined
            ? ranked
            : ranked.map((entry) => {
                if (entry.kind !== "harness" || entry.harnessId === null) return entry;
                const owner = ownerOf(entry.harnessId);
                return owner === undefined ? entry : { ...entry, owner };
              }),
        actions: [
          ...matchActions(q, harnesses, 5, allowed),
          ...(mayAsk === true ? [askRow(q)] : []),
        ],
        indexed,
        size: held.length,
      };
    },
    size: () => cacheSize(cache),
    forget: (harnessId) => {
      cache.delete(harnessId);
    },
  };
}

function cacheSize(cache: Map<string, { entries: readonly HeldEntry[] }>): number {
  let n = 0;
  for (const value of cache.values()) n += value.entries.length;
  return n;
}

// ---------------------------------------------------------------------------
// One search of Home
// ---------------------------------------------------------------------------

export type HomeSearch = {
  readonly query: URLSearchParams;
  /** The harnesses the caller may read. */
  readonly harnesses: readonly IndexHarness[];
  readonly hangarRoot: string;
  readonly now: () => number;
  /** Who is asking; absent, no content and no action is given. */
  readonly access: RequestAccess | undefined;
  readonly ownerOf: NonNullable<OmniSearchOptions["ownerOf"]>;
  /** Whether Home's assistant answers questions now. */
  readonly assistantAnswers: boolean;
};

/** What a fact or an article says of itself when it is not one to jump to. */
const isLive = ({ item, status }: SearchDoc): boolean =>
  item === undefined ||
  !["superseded", "expired", "archived", "cleared", "retired", "deleted-restorable"].includes(
    status ?? "",
  );

/** A hit of the search index as a row of the box, or nothing for one it has no place for. */
function entryOfHit(
  ref: string,
  hit: { readonly title: string; readonly asOf: string; readonly thredz: boolean },
  { id, specName }: IndexHarness,
): HeldEntry | undefined {
  const base = { harnessId: id, source: specName, indexedAt: hit.asOf };
  const last = ref.slice(ref.lastIndexOf("/") + 1);
  const item = parseKnowledgeId(last);
  if (item === undefined) {
    // A conversation nobody named is known by its id.
    const title = hit.title === "session" ? last : hit.title;
    return {
      kind: "session",
      id: last,
      title,
      also: last,
      subtitle: `session · ${specName}`,
      href: href(id, "work", "sessions", last),
      ...base,
    };
  }
  if (item.store === "wiki") {
    return {
      kind: "wiki",
      id: item.localId,
      title: hit.title,
      also: item.localId.replace(/-/g, " "),
      subtitle: `wiki · ${specName}`,
      href: hit.thredz
        ? href(id, "knowledge", "thredz")
        : href(id, "knowledge", "wiki", item.localId),
      ...base,
    };
  }
  return {
    kind: "fact",
    id: item.localId,
    title: hit.title,
    subtitle: `facts · ${specName}`,
    href: href(id, "knowledge", "memory"),
    ...base,
  };
}

/**
 * `GET /api/search`: the box's answer for one caller. A harness's own index answers for its
 * conversations, articles and facts; what it holds no index for is listed by name; and
 * nothing the caller may not see is ranked, counted or shown.
 */
export async function searchHome(index: OmniIndex, opts: HomeSearch): Promise<OmniResults> {
  registerHomeSearchProviders();
  const { query, harnesses, hangarRoot, now, access, ownerOf, assistantAnswers } = opts;
  const q = (query.get("q") ?? "").trim();
  const asked = Number.parseInt(query.get("limit") ?? "", 10);
  const limit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 100) : OMNI_LIMIT;
  const byId = new Map(harnesses.map((harness) => [harness.id, harness]));
  const gate = searchGate({ hangarRoot, now }, access);
  const shown = ({ kind, harnessId, id, decision }: HeldEntry): boolean => {
    const harness = harnessId === null ? undefined : byId.get(harnessId);
    if (harness === undefined) return false;
    const about =
      kind === "session"
        ? { kind, ref: `${harness.id}/session/${id}` }
        : decision !== undefined
          ? { kind: "decision" as const, ref: `${harness.id}/decision/${decision}` }
          : undefined;
    return about === undefined || gate({ hrn: harness.id, dir: harness.dir }, about) !== false;
  };
  const entries: HeldEntry[] = [];
  const unindexed = new Set<string>();
  if (q !== "") {
    const answer = await searchKnowledge({
      q,
      harnesses: harnesses.map(({ id, dir, specName }) => ({ hrn: id, dir, name: specName })),
      hangarRoot,
      canRead: (hrn) => byId.has(hrn),
      canReadContent: (hrn) => access?.canReadContent(hrn) === true,
      allowDoc: gate,
      kinds: ["session", "wiki", "facts"],
      indexedOnly: true,
      limit: 100,
      now: () => new Date(now()),
      rankBy: (doc, title) =>
        isLive(doc)
          ? Math.max(
              scoreMatch(title, q),
              doc.kind === "facts" ? 0 : scoreMatch(nameIn(doc.ref), q),
            )
          : 0,
    });
    for (const id of answer.coverage.namesOnly) unindexed.add(id);
    for (const hit of answer.items) {
      const harness = byId.get(hit.source.harness);
      if (harness === undefined) continue;
      const row = entryOfHit(
        hit.ref,
        {
          title: hit.title,
          asOf: hit.freshness.asOf,
          thredz: hit.source.backend === "thredz",
        },
        harness,
      );
      if (row !== undefined) entries.push(row);
    }
  }
  const allowed = (permission: string, harness: string): boolean =>
    access?.authorize(permission, { harness }).allow === true;
  return index.search(q, harnesses, limit, {
    ownerOf,
    allowed,
    mayAsk: assistantAnswers && harnesses.some(({ id }) => allowed("home.assistant.use", id)),
    shown,
    found: {
      harnesses: new Set([...byId.keys()].filter((id) => !unindexed.has(id))),
      entries,
    },
  });
}

/** The name in a ref: a conversation's id, or an article's slug as words. */
function nameIn(ref: string): string {
  const last = ref.slice(ref.lastIndexOf("/") + 1);
  return parseKnowledgeId(last)?.localId.replace(/-/g, " ") ?? last;
}
