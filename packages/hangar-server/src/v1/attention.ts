/**
 * The attention area in Home (#517, #513): one list of everything that needs a person
 * across the harnesses the caller may read, served from `@crewhaus/attention`, what a
 * person does about an item (`./attention-acts`), and the `attention.*` events those acts
 * are on a harness's stream.
 *
 * - `attention.list`, `attention.get` and `attention.metrics` read each visible harness's
 *   attention read model (the projection Home's projector keeps, or a fold on the spot
 *   when there is none yet), add the Advisor findings Home last gathered for it, and
 *   group failed runs across those harnesses only. Harnesses are filtered before anything
 *   is counted, so a group never names or counts one the caller may not read.
 * - Tool input and question text (`body`) reach only a caller who may read that harness's
 *   content; the router's one masker masks it on the way out. A request of a conversation
 *   that used private profile notes is listed, opened and decided with its body left out and
 *   `hidden: ["people"]` in its place, for a caller it is not released to.
 * - A harness whose sessions folder lies outside it is named in `unreachable` whether or
 *   not anything is listed.
 * - No read gathers Advisor findings: the `attention-advisor` sweep does, a few harnesses
 *   a minute, off the request path, and keeps them in Home's index.
 */
import {
  type AdvisorFinding,
  type AttentionModel,
  type AttentionProjection,
  type HarnessAttention,
  type HarnessFacts,
  advisorSnapshotRecord,
  advisorSnapshotRel,
  assembleInbox,
  attentionEventOf,
  attentionListBody,
  overviewOf as attentionOverviewOf,
  attentionProjection,
  authoritySnapshotRecord,
  authoritySnapshotRel,
  folderReadable,
  gatherAuthority,
  harnessAttention,
  metricsOf,
  readAdvisorSnapshot,
  readAuthoritySnapshot,
  readConflictSnapshot,
  windowMs,
} from "@crewhaus/attention";
import { classReached } from "@crewhaus/attention/act";
import {
  ATTENTION_BANDS,
  ATTENTION_ID_RE,
  ATTENTION_KINDS,
  type AttentionItem,
  type AttentionYou,
  attentionRef,
  parseRef,
} from "@crewhaus/control-contract";
import { attentionActionsLedger, writeIndexRecord } from "@crewhaus/control-records";
import { type Projection, mergeItemOf, mergeRecordsOf, readModel } from "@crewhaus/control-service";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { harnessEnvFacts, readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import { PEOPLE_SENSITIVITY } from "../access";
import { conflictTextOf } from "../knowledge-conflicts";
import { type RequestAsked, peopleShownOf } from "../people-marks";
import type { Sweep } from "../scheduler-host";
import type { HomePorts } from "../sweeps";
import type { HomeAreaRuntime } from "./areas";
import { attentionActHandlers, peopleOf } from "./attention-acts";
import { AUTHORITY_HANDLERS } from "./authority";
import type { RefResolver, V1Context, V1Handler } from "./context";
import { actorOf } from "./decisions";
import { V1Error } from "./errors";
import type { EnvelopeFields, StreamSourceDecl } from "./event-map";
import { fleetSnapshot } from "./lists";
import { NOTIFICATION_HANDLERS, notificationsSweep } from "./notifications";
import { entryOf, liveDirOf, visibleHarnesses } from "./resolve";

/** The env chain as the attention fold asks of it: names, where they are set, the session root. */
const HOME_FACTS = harnessEnvFacts();

/** The attention read model Home's projector keeps, one file per harness. */
export const ATTENTION_PROJECTION: AttentionProjection = attentionProjection(HOME_FACTS);

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Home's facts for one harness: the env chain, and the agreement's snapshot the
 * `attention-authority` sweep keeps for it in Home's index. No read gathers it.
 */
function factsFor(hangarRoot: string, hrn: string, dir: string): HarnessFacts {
  const records = mergeRecordsOf(dir);
  return {
    envVars: (d) => HOME_FACTS.envVars(d),
    envNameFile: (d, name) => HOME_FACTS.envNameFile(d, name),
    authoritySnapshot: (d) => (d === dir ? readAuthoritySnapshot(hangarRoot, hrn) : undefined),
    // What it knows that disagrees, which the `knowledge-conflicts` sweep keeps the same way.
    knowledgeConflicts: (d) => (d === dir ? readConflictSnapshot(hangarRoot, hrn) : undefined),
    // A merge decision's pull request and repository, from the harness's own records.
    mergeItem: (d, ref) => {
      if (d !== dir) return undefined;
      const item = mergeItemOf(d, ref, records);
      return item === undefined
        ? undefined
        : { pr: item.pr, binding: item.binding.name, head: item.published };
    },
  };
}

/** One harness's items, read from its model as of now, with Home's Advisor findings for it. */
export function harnessAttentionOf(
  hangarRoot: string,
  entry: Pick<HangarHarnessEntry, "id">,
  dir: string,
  now: number,
  content: boolean,
  viewer?: string,
  people: {
    readonly sessionShown?: (session: string | undefined) => boolean;
    readonly requestShown?: (request: RequestAsked) => boolean;
  } = {},
): HarnessAttention {
  const read = readModel(hangarRoot, entry.id, dir, ATTENTION_PROJECTION, now);
  const shut = !folderReadable(dir);
  const stale = read.stale || shut;
  const advisor = readAdvisorSnapshot(hangarRoot, entry.id);
  return harnessAttention(
    read.state,
    {
      harness: entry.id,
      dir,
      now,
      content,
      freshness: { asOf: iso(now), mode: read.freshness, ...(stale ? { stale: true } : {}) },
      runsBehind: shut || read.behind?.includes("runs") === true,
      ...(viewer !== undefined ? { viewer } : {}),
      ...people,
    },
    { facts: factsFor(hangarRoot, entry.id, dir), ...(advisor !== undefined ? { advisor } : {}) },
  );
}

/**
 * A harness's open items by band, as its overview row shows them: counted with the
 * Advisor's findings Home gathered for it, so `fix` and `consider` include them, and
 * with no `decide` count when its approvals cannot be read here, never a zero.
 */
export function attentionCountsOf(
  hangarRoot: string,
  hrn: string,
  dir: string,
  state: unknown,
  now: number,
): Record<string, unknown> {
  const advisor = readAdvisorSnapshot(hangarRoot, hrn);
  const counts = attentionOverviewOf(state as AttentionModel, dir, now, {
    facts: factsFor(hangarRoot, hrn, dir),
    ...(advisor !== undefined ? { advisor } : {}),
  });
  if (counts.unreachable !== true) return counts;
  const { decide: _unknown, ...rest } = counts;
  return rest;
}

function invalid(reason: string, message: string): V1Error {
  return new V1Error({ status: 400, code: "invalid", reason, message });
}

/** One of a closed list, or 400 naming the field. */
function oneOf<T extends string>(
  query: Readonly<Record<string, string>>,
  name: string,
  list: readonly T[],
): T | undefined {
  const value = query[name];
  if (value === undefined) return undefined;
  if (!(list as readonly string[]).includes(value)) {
    throw invalid(name, `${name} is one of: ${list.join(", ")}.`);
  }
  return value as T;
}

type Scope = {
  /** The harnesses read, after the caller's visibility and the `harness` filter. */
  readonly harnesses: ReadonlyArray<{ readonly entry: HangarHarnessEntry; readonly dir: string }>;
  /** How many harnesses the caller may read, before the `harness` filter. */
  readonly visible: number;
};

/** The visible harnesses this request reads: filtered BEFORE anything is folded or counted. */
function scopeOf(ctx: V1Context): Scope {
  const visible = visibleHarnesses(ctx.deps);
  const hint = ctx.query["harness"];
  const named = hint === undefined ? undefined : entryOf(ctx.deps, hint);
  const harnesses = visible
    .filter((entry) => hint === undefined || entry.id === named?.id)
    .flatMap((entry) => {
      const dir = liveDirOf(entry);
      return dir === undefined ? [] : [{ entry, dir }];
    });
  return { harnesses, visible: visible.length };
}

/**
 * What a harness's read holds, as it is served: a request's item says what is withheld of it
 * (`hidden`), so its own mark, which the exit withholds a whole item by, stays out.
 */
function served(read: HarnessAttention): HarnessAttention {
  return {
    ...read,
    items: read.items.map((drafted) => {
      if (drafted.item.source.kind !== "approval") return drafted;
      const { sensitivity: _mark, ...item } = drafted.item;
      return { ...drafted, item };
    }),
  };
}

async function perHarnessOf(
  ctx: V1Context,
  scope: Scope,
  now: number,
): Promise<HarnessAttention[]> {
  const actor = actorOf(ctx);
  // What a review entry quotes goes with the conversation it is from, and a request's input
  // with its run and conversation: one check per harness answers both.
  const shown = peopleShownOf(ctx.deps, ctx.access);
  return Promise.all(
    scope.harnesses.map(async ({ entry, dir }) => {
      // What a person hid from their own list is hidden from theirs alone: the harness's
      // records name them its own way, and a read that cannot tell hides nothing.
      const viewer = await ctx.deps.control.decisions
        .readActorOf(dir, actor)
        .catch(() => undefined);
      const harness = { id: entry.id, dir };
      return served(
        harnessAttentionOf(
          ctx.deps.hangarRoot,
          entry,
          dir,
          now,
          ctx.access.canReadContent(entry.id),
          viewer,
          {
            sessionShown: (session) => shown.session(harness, session),
            requestShown: (request) => shown.request(harness, request),
          },
        ),
      );
    }),
  );
}

/** What the caller may do in each harness the items listed are about. */
function youOf(ctx: V1Context, scope: Scope, items: readonly AttentionItem[]): AttentionYou[] {
  const about = new Set(
    items.flatMap((item) => [
      ...(item.harnesses ?? []),
      ...(item.harness !== undefined ? [item.harness] : []),
    ]),
  );
  const named = [
    ...new Set(
      items.flatMap((item) =>
        item.choices.flatMap((choice) =>
          choice.permission !== undefined ? [choice.permission] : [],
        ),
      ),
    ),
  ];
  const deps = {
    decisions: ctx.deps.control.decisions,
    now: ctx.deps.now,
    approvers: ctx.deps.control.approvers,
  };
  const actor = actorOf(ctx);
  return scope.harnesses
    .filter(({ entry }) => about.has(entry.id))
    .map(({ entry, dir }) => {
      const may = (permission: string) =>
        ctx.access.authorize(permission, { harness: entry.id }).allow;
      const act = may("h.decision.resolve");
      return {
        harness: entry.id,
        act,
        class: act ? classReached({ dir, actor }, deps) : null,
        content: ctx.access.canReadContent(entry.id),
        can: named.filter(may),
      };
    });
}

function snapshotAtOf(ctx: V1Context): string {
  const read = ctx.deps.home.signIn.snapshot();
  return fleetSnapshot(read.state === "present" ? read.snapshot.epoch : 0);
}

const list: V1Handler = async (ctx) => {
  const raw = ctx.query["limit"];
  const limit = raw === undefined ? 50 : Number(raw);
  if (ctx.query["cursor"] !== undefined) {
    throw invalid("cursor", "This list is one page and takes no cursor.");
  }
  if (raw !== undefined && (!/^[0-9]{1,3}$/.test(raw) || limit < 1 || limit > 500)) {
    throw invalid("limit", "limit is a whole number from 1 to 500.");
  }
  const kind = oneOf(ctx.query, "kind", ATTENTION_KINDS);
  const band = oneOf(ctx.query, "band", ATTENTION_BANDS);
  const state = oneOf(ctx.query, "state", ["open", "all"] as const) ?? "open";
  const now = ctx.deps.now();
  const scope = scopeOf(ctx);
  const inbox = assembleInbox(await perHarnessOf(ctx, scope, now), now, {
    state,
    ...(kind !== undefined ? { kind } : {}),
    ...(band !== undefined ? { band } : {}),
  });
  const names = new Map(
    scope.harnesses.map(({ entry }) => [entry.id, entry.slug ?? entry.specName]),
  );
  const body = attentionListBody(inbox, {
    limit,
    filtered: kind !== undefined || band !== undefined || ctx.query["harness"] !== undefined,
    visible: scope.visible,
    nameOf: (id) => names.get(id),
    snapshotAt: snapshotAtOf(ctx),
  });
  // An assignee is named on the item's harness, and a group item's on every harness it lists.
  const groupsOf = new Map(scope.harnesses.map(({ entry }) => [entry.id, entry.groups]));
  const people = peopleOf(
    ctx,
    body.items.map((item) => ({
      id: item.assignee,
      on: [...(item.harness !== undefined ? [item.harness] : []), ...(item.harnesses ?? [])].map(
        (id) => ({ id, groups: groupsOf.get(id) ?? [] }),
      ),
    })),
  );
  return {
    status: 200,
    body: {
      ...body,
      ...(people.length > 0 ? { people } : {}),
      you: youOf(ctx, scope, body.items),
    },
  };
};

const MISSING = (): V1Error =>
  new V1Error({
    status: 404,
    code: "not_found",
    reason: "attention_unknown",
    message: "No item has that ref here.",
  });

/** The `att_` id a `{ref}` names: the full `home/attention/…` ref or a bare id. */
function idOfRef(raw: string): string | undefined {
  if (ATTENTION_ID_RE.test(raw)) return raw;
  const parsed = parseRef(raw);
  if ("error" in parsed || parsed.kind !== "attention" || parsed.scope !== "home") {
    return undefined;
  }
  return ATTENTION_ID_RE.test(parsed.id) ? parsed.id : undefined;
}

/**
 * One item, found among the harnesses the caller may read only, in any state. An unknown
 * ref, one about a harness the caller may not read, and an item about people the caller
 * may not see (the list withholds it) answer the same 404. A request is never one of those:
 * it is found, and says what is withheld of it.
 */
async function findItem(
  ctx: V1Context,
  raw: string,
): Promise<{ item: AttentionItem; dir?: string }> {
  const id = idOfRef(raw);
  if (id === undefined) throw MISSING();
  const now = ctx.deps.now();
  const scope = scopeOf(ctx);
  const inbox = assembleInbox(await perHarnessOf(ctx, scope, now), now, { state: "all" });
  const ref = attentionRef(id);
  const item = inbox.all.find((candidate) => candidate.ref === ref);
  if (item === undefined) throw MISSING();
  if (
    item.sensitivity === PEOPLE_SENSITIVITY &&
    !ctx.access.peopleAllowed(item as unknown as Readonly<Record<string, unknown>>)
  ) {
    throw MISSING();
  }
  const dir =
    item.harness === undefined
      ? undefined
      : scope.harnesses.find((h) => h.entry.id === item.harness)?.dir;
  return dir === undefined ? { item } : { item, dir };
}

/**
 * An item that names two things a harness knows, with what they are about and what each says,
 * read from its stores now: only here, for one item, and only for a reader of the content.
 */
async function withSides(ctx: V1Context, item: AttentionItem, dir: string): Promise<AttentionItem> {
  if (item.kind !== "source-conflict" || item.harness === undefined) return item;
  if (!ctx.access.canReadContent(item.harness)) return { ...item, bodyWithheld: true };
  const harness = { id: item.harness, dir };
  const found = await conflictTextOf(harness, item.evidenceRev, ctx.deps.now);
  return found === undefined
    ? item
    : { ...item, body: { about: found.about, a: found.a, b: found.b } };
}

const get: V1Handler = async (ctx) => {
  const { item, dir } = await findItem(ctx, ctx.params["ref"] ?? "");
  if (dir === undefined) return { status: 200, body: item };
  return { status: 200, body: await withSides(ctx, item, dir), scrubDir: dir };
};

const metrics: V1Handler = async (ctx) => {
  const since = ctx.query["since"] ?? "30d";
  const span = windowMs(since);
  if (span === undefined) throw invalid("since", "since is a window like 30d, 12h or 90m.");
  const now = ctx.deps.now();
  const scope = scopeOf(ctx);
  const perHarness = await perHarnessOf(ctx, scope, now);
  const inbox = assembleInbox(perHarness, now, { state: "all" });
  return {
    status: 200,
    body: {
      ...metricsOf({ items: inbox.all, decisions: inbox.decisions }, { since: now - span, now }),
      harnesses: scope.harnesses.length,
      ...(inbox.unreachable.length > 0 ? { unreachable: inbox.unreachable } : {}),
    },
  };
};

/** `refs.resolve` for `home/attention/att_…`: where the item opens, and its revision. */
const resolveAttention: RefResolver = async (ctx, ref) => {
  const { item, dir } = await findItem(ctx, `${ref.scope}/${ref.kind}/${ref.id}`);
  const href = `/#/home/needs-you?item=${ref.id}`;
  const base = ctx.deps.baseUrl;
  return {
    status: 200,
    body: {
      kind: "attention",
      href,
      ...(base !== undefined ? { url: `${base.replace(/\/+$/, "")}${href}` } : {}),
      rev: `${item.state}:${item.evidenceRev}`,
      summary: `An item that needs a person: ${item.kind}`,
    },
    ...(dir !== undefined ? { scrubDir: dir } : {}),
  };
};

// ---------------------------------------------------------------------------
// The Advisor snapshot sweep
// ---------------------------------------------------------------------------

/** How often the sweep runs, and how old a harness's snapshot is before it is gathered again. */
export const ADVISOR_SWEEP_EVERY_MS = 60_000;

/** At most this many harnesses are gathered on one tick. */
export const ADVISOR_SWEEP_PER_TICK = 4;

/**
 * The sweep that keeps each harness's Advisor snapshot: on each tick, at most
 * {@link ADVISOR_SWEEP_PER_TICK} harnesses whose snapshot is older than a minute, oldest
 * first, through Home's `advisorItems` port (it runs the preflight; no read does). A
 * harness whose gathering failed waits a minute before it is tried again, so one that
 * keeps failing never holds back the rest.
 */
export function advisorSnapshotSweep(): Sweep<HomePorts> {
  const tried = new Map<string, number>();
  return {
    name: "attention-advisor",
    everyMs: ADVISOR_SWEEP_EVERY_MS,
    run: async ({ home, now, warn }) => {
      const gather = home.advisorItems;
      if (gather === undefined) return;
      const due = home
        .liveHarnesses()
        .map((harness) => {
          const snapshot = readAdvisorSnapshot(home.hangarRoot, harness.id);
          const at = snapshot === undefined ? Number.NEGATIVE_INFINITY : Date.parse(snapshot.at);
          const last = Math.max(
            Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY,
            tried.get(`${home.hangarRoot}\0${harness.id}`) ?? Number.NEGATIVE_INFINITY,
          );
          return { harness, last };
        })
        .filter(({ last }) => now - last >= ADVISOR_SWEEP_EVERY_MS)
        .sort((a, b) => a.last - b.last || (a.harness.id < b.harness.id ? -1 : 1))
        .slice(0, ADVISOR_SWEEP_PER_TICK);
      for (const { harness } of due) {
        tried.set(`${home.hangarRoot}\0${harness.id}`, now);
        let items: readonly AdvisorFinding[];
        try {
          items = await gather(harness);
        } catch (err) {
          warn(
            `the Advisor findings of ${harness.id} were not gathered: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        const written = writeIndexRecord(
          home.hangarRoot,
          advisorSnapshotRel(harness.id),
          advisorSnapshotRecord(iso(now), items),
        );
        if (!written.ok) {
          warn(`the Advisor findings of ${harness.id} were not kept: ${written.reason}`);
        }
      }
    },
  };
}

export const ATTENTION_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "attention.list": list,
  "attention.get": get,
  "attention.metrics": metrics,
  ...attentionActHandlers(findItem),
  // The agreement: Setup › Authority's two reads.
  ...AUTHORITY_HANDLERS,
};

// ---------------------------------------------------------------------------
// The event stream
// ---------------------------------------------------------------------------

/** An actions line as its event: the item's ref, who acted and closed codes. */
export function attentionLineEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
): EnvelopeFields | undefined {
  const event = attentionEventOf(record);
  if (event === undefined) return undefined;
  return {
    type: event.type,
    at: event.at,
    ingestedAt: event.at,
    harness,
    sensitivity: event.sensitivity,
    attention: event.attention,
    actor: event.actor,
    payload: event.payload,
  };
}

// ---------------------------------------------------------------------------
// The agreement snapshot sweep
// ---------------------------------------------------------------------------

/** At most this many harnesses have their agreement facts gathered on one tick. */
export const AUTHORITY_SWEEP_PER_TICK = 8;

/**
 * The sweep that keeps each harness's agreement snapshot (#517): on each tick, at most
 * {@link AUTHORITY_SWEEP_PER_TICK} harnesses whose snapshot is older than a minute, oldest
 * first. It reads the harness's active deployment record, settings file and approvals
 * (`gatherAuthority`) and writes the snapshot to Home's index, so the policy-conflict and
 * authority-proposal items are read from there and no read opens those files.
 */
export function authoritySnapshotSweep(): Sweep<HomePorts> {
  const tried = new Map<string, number>();
  return {
    name: "attention-authority",
    everyMs: ADVISOR_SWEEP_EVERY_MS,
    run: async ({ home, now, warn }) => {
      const due = home
        .liveHarnesses()
        .map((harness) => {
          const snapshot = readAuthoritySnapshot(home.hangarRoot, harness.id);
          const at = snapshot === undefined ? Number.NEGATIVE_INFINITY : Date.parse(snapshot.at);
          const last = Math.max(
            Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY,
            tried.get(`${home.hangarRoot}\0${harness.id}`) ?? Number.NEGATIVE_INFINITY,
          );
          return { harness, last };
        })
        .filter(({ last }) => now - last >= ADVISOR_SWEEP_EVERY_MS)
        .sort((a, b) => a.last - b.last || (a.harness.id < b.harness.id ? -1 : 1))
        .slice(0, AUTHORITY_SWEEP_PER_TICK);
      for (const { harness } of due) {
        tried.set(`${home.hangarRoot}\0${harness.id}`, now);
        let gathered: ReturnType<typeof gatherAuthority>;
        try {
          gathered = gatherAuthority(harness.dir, readHarnessEnvFiles(harness.dir).vars);
        } catch (err) {
          warn(
            `the agreement facts of ${harness.id} were not gathered: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        const written = writeIndexRecord(
          home.hangarRoot,
          authoritySnapshotRel(harness.id),
          authoritySnapshotRecord(iso(now), gathered),
        );
        if (!written.ok) {
          warn(`the agreement facts of ${harness.id} were not kept: ${written.reason}`);
        }
      }
    },
  };
}

/** What people did about a harness's items, as that harness's stream sends it. */
export const ATTENTION_STREAM_SOURCE: StreamSourceDecl = {
  name: "attention",
  source: attentionActionsLedger,
  eventOf: attentionLineEvent,
};

/** The attention area's entry. */
export const HOME_ATTENTION: HomeAreaRuntime = {
  area: "attention",
  sweeps: [advisorSnapshotSweep(), authoritySnapshotSweep(), notificationsSweep()],
  handlers: { ...ATTENTION_HANDLERS, ...NOTIFICATION_HANDLERS },
  refResolvers: { attention: resolveAttention },
  projections: [ATTENTION_PROJECTION as unknown as Projection<unknown>],
  streamSources: [ATTENTION_STREAM_SOURCE],
};
