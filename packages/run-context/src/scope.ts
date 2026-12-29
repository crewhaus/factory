/**
 * The ambient scope: what a library that hands work to a run knows about that
 * run's input, carried to the run's first `RunContext` without a parameter.
 *
 * A library that takes run input in, such as the managed gateway or the queue
 * consumer, classifies the text where it enters and runs the run's handler
 * inside {@link withInboundContent}. The handler's code was compiled from a
 * spec and creates the run's context itself; the first `createRunContext`
 * created inside the scope adopts the scope's entries: it tags each one into
 * its lineage at the entry's origin (`tagContent`, so the egress check sees
 * the text), and for an entry kept with a warning it publishes one
 * `permission_decision` event (`outcome: "warned"`) on its trace bus and logs
 * one line naming the origin, the door, the rule ids and the score (never the
 * text). Child and side-call contexts created later in the same scope adopt
 * nothing. With no scope, `createRunContext` adopts nothing: no lineage key, no
 * event and no log line.
 *
 * The event lands in the bus's replay buffer, so a stream that replays the
 * run's events (a managed `runs.subscribe`) carries it; it is published
 * before the runtime attaches its own subscribers, so the log line is what an
 * operator of a process without such a stream sees.
 *
 * The same store carries the run's lineage: {@link runWithScope} names what
 * started the work (`trigger`), what it may be resumed as (`resumeScope`), the
 * work item it serves and the parked run it continues. Every context created
 * inside takes these for any field its own options leave unset; `continues`
 * goes to the first context only, like the run input. It can also name who the
 * run serves (`subject`), which no context carries: {@link currentSubject}
 * reads it, for the run row's keyed digest.
 *
 * It can also name the run's id (`runId`), when a library recorded the work
 * under one before the run's code started: the first context created inside
 * with neither a `runId` nor a `parent` of its own takes it, and every later
 * one such mints its own id and records the first as its `parent`, so one id
 * names one run. A context given `runId` or `parent` is left as it is. An id
 * that is not a canonical run id is dropped, with one warning naming the
 * field. Nothing reads it from the environment.
 *
 * One store, kept on `globalThis` under
 * `Symbol.for("@crewhaus/run-context/ambient")`, so two copies of this package
 * in one process (a bundle that duplicated it) share it. Two helpers open a
 * nested scope on it, {@link withInboundContent} and {@link runWithScope}, and
 * both follow one contract: copy the current store, and copy its shared slots
 * (`inbound`, `run.continues` and `run.runId`) BY REFERENCE (never a clone of
 * their `consumed`/`taken` flag), so a context created in the nested scope
 * consumes the same entries the outer one would. Only {@link withInboundContent}
 * replaces `inbound`; only a {@link runWithScope} that names `continues` or
 * `runId` replaces that slot. Either helper nests inside the other.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { CANONICAL_RUN_ID_RE, type Trigger } from "@crewhaus/control-contract";
import {
  type FenceEndpoint,
  type LocalityFence,
  PROXY_VARIABLES,
  type ProxyEnvironment,
  fenceRefusal,
  intersectFences,
  withProxies,
} from "./hosts";
import type { TrustOrigin } from "./index";

export {
  type FenceEndpoint,
  type GoogleEndpoint,
  type GoogleFamily,
  type LocalityFence,
  type ProxyEnvironment,
  type ProxyHop,
  endpointLocality,
  endpointOfUrl,
  fenceCovers,
  fenceRefusal,
  googleEndpointOf,
  hostOfUrl,
  intersectFences,
  isLoopbackHost,
  proxiesOf,
  withProxies,
} from "./hosts";

/** Run input a library classified and kept, waiting for the run's first context. */
export type InboundContent = {
  readonly content: string;
  readonly origin: TrustOrigin;
  /** Where it came in, e.g. `runs.create`, `runs.continue`, `queue`. */
  readonly door: string;
  /** Set when the text was kept with a warning: the verdict, never the text. */
  readonly warning?: { readonly rules: readonly string[]; readonly score: number };
};

/** Shared and mutable: every scope nested inside holds the same object. */
type InboundSlot = { readonly entries: readonly InboundContent[]; consumed: boolean };

/**
 * What a library knows about the run it hands work to. Every field is
 * optional; a field a context's own options set wins over the scope's.
 */
export type RunScope = {
  /** What the run may be resumed as: `session:`, `job:`, `lane:`, `run:` or `work:` and an id. */
  readonly resumeScope?: string;
  /** What started the run. */
  readonly trigger?: Trigger;
  /** The parked run this one continues. Taken by the first context in the scope only. */
  readonly continues?: string;
  /** The work item (`wi_…`) the run serves. */
  readonly workItem?: string;
  /**
   * Who the run serves, as a verified source named them (a managed daemon's
   * `app:<tenant>:<sub>`, from the token's verified `sub`). Read with
   * {@link currentSubject}; it never goes on a context, its lineage or a trace
   * envelope, and a run row holds only a keyed digest of it.
   */
  readonly subject?: string;
  /**
   * The run's id: taken by the first context created inside with no `runId` and no
   * `parent` of its own; later ones record it as their `parent`.
   */
  readonly runId?: string;
  /**
   * The approval (`appr_…`) whose parked call this work re-drives, named by the library
   * that re-drives it once the approval is granted. Read with {@link currentRedrive}; it
   * never goes on a context. While its harness is paused, a loop is admitted on a grant
   * only when this names that grant's approval.
   */
  readonly redrives?: string;
  /**
   * Where the run's model calls may go, armed by a conversation that uses a
   * person's profile notes under a grant that limits them. Read with
   * {@link currentLocality}; every model resolution and every request made
   * inside the scope checks it. A nested scope that names none keeps it; one
   * that names its own gets what both allow ({@link intersectFences}).
   */
  readonly locality?: LocalityFence;
  /**
   * What a conversation that may use a person's profile notes holds its tools and
   * sub-agents to. Read with {@link currentPeopleRule}, by the loop that armed it and by
   * every loop it starts. A nested scope that names none keeps it; one that names its own
   * is held to both.
   */
  readonly peopleRule?: PeopleRule;
  /**
   * Whether what the run in this scope holds may come from a person's records by what is on
   * record of its run and conversation, or that can't be told. Asked when the run asks a
   * person something ({@link peopleStamp}), so a run marked since the scope opened counts. A
   * nested scope that names its own answers for both.
   */
  readonly peopleRun?: () => boolean;
};

/**
 * The rule of a conversation that may use a person's profile notes. It holds functions and
 * the ids they are asked about: never a note, a person or a heading.
 */
export type PeopleRule = {
  /** Whether this conversation, or one it descends from, has used a profile. */
  readonly touched: () => boolean;
  /**
   * What a call to an external tool is held to, asked at each call. `refuse`: it never
   * runs, since the notes stay on this computer, or the resumed conversation was sent notes
   * the run has not been sent again. `block`: the words of a note the run was sent block it
   * (a note corrected since is recognized by its new words only). `warn`: they warn, since
   * every grant the conversation used names the tool. `undefined`: no rule.
   */
  readonly externalTool: (toolName: string) => "refuse" | "block" | "warn" | undefined;
  /**
   * Record a sub-agent as part of the conversation, before anything of it is written.
   * Answers false when it could not be recorded: the sub-agent is then not started.
   * `parent` is the run that starts it.
   */
  readonly childStarts: (child: {
    readonly session: string;
    readonly run: string;
    readonly parent?: string;
  }) => Promise<boolean>;
};

/** The people rule the current scope arms, or `undefined` with none. */
export function currentPeopleRule(): PeopleRule | undefined {
  return ambient().getStore()?.run?.peopleRule;
}

/**
 * The mark a record of what the current scope asks a person carries: `people` when its
 * conversation, or one it descends from, used a person's profile notes, when its run, or one
 * it shares its input with, is marked as having read a person's records
 * ({@link RunScope.peopleRun}), or when that can't be told. Nothing otherwise, so spreading
 * it adds no key. The one place that decides it: a reader of the record goes by the mark.
 *
 * First consumers: a parked tool request, and tool-work's request over an agreement's limits.
 */
export function peopleStamp(): { readonly sensitivity?: "people" } {
  const run = ambient().getStore()?.run;
  return run?.peopleRule?.touched() === true || run?.peopleRun?.() === true
    ? { sensitivity: "people" }
    : {};
}

/** How strict an answer of {@link PeopleRule.externalTool} is. */
const STRICTNESS = { refuse: 3, block: 2, warn: 1 } as const;

/**
 * The rule that holds to both `outer` and `inner`: touched when either is, the stricter
 * answer for a tool, and a sub-agent recorded by both.
 */
function bothRules(outer: PeopleRule | undefined, inner: PeopleRule): PeopleRule {
  if (outer === undefined) return inner;
  return {
    touched: () => outer.touched() || inner.touched(),
    externalTool: (toolName) => {
      const answers = [outer.externalTool(toolName), inner.externalTool(toolName)] as const;
      const [a, b] = answers.map((answer) => (answer === undefined ? 0 : STRICTNESS[answer]));
      return (a ?? 0) >= (b ?? 0) ? answers[0] : answers[1];
    },
    childStarts: async (child) => {
      const recorded = await outer.childStarts(child);
      return (await inner.childStarts(child)) && recorded;
    },
  };
}

/** Whether `inner` says so, or `outer` does. */
function eitherRun(outer: (() => boolean) | undefined, inner: () => boolean): () => boolean {
  return outer === undefined ? inner : () => inner() || outer();
}

/** The locality fence the current scope arms, or `undefined` with none. */
export function currentLocality(): LocalityFence | undefined {
  return ambient().getStore()?.run?.locality;
}

/** Where the values seen are kept, on `globalThis`. */
export const PROXY_VALUES_KEY = Symbol.for("@crewhaus/run-context/proxy-values");

/**
 * What the proxy variables (`PROXY_VARIABLES`) may hold for this process's next request, for
 * `withProxies` and `proxiesOf`: every value seen here since this module loaded, with one
 * that is not set seen as empty. A runtime may keep a value that was replaced, emptied or
 * removed from `process.env`, or not take up a new one, so a change made while the process
 * runs only adds: a proxy that was set stays one a request may go through, and a bypass
 * list counts only when it named the host from the start. Two copies of this package in one
 * process share the values.
 *
 * They are read as this module loads and at each call, with the options the process was
 * started with counted as `BUN_OPTIONS`. A value set and taken away again between two reads
 * is not seen.
 */
export function proxyVariablesInEffect(): ProxyEnvironment {
  const holder = globalThis as unknown as Record<symbol, Map<string, Set<string>> | undefined>;
  const seen = holder[PROXY_VALUES_KEY] ?? new Map<string, Set<string>>();
  holder[PROXY_VALUES_KEY] = seen;
  for (const name of PROXY_VARIABLES) {
    const values = seen.get(name) ?? new Set<string>();
    seen.set(name, values.add(process.env[name] ?? ""));
  }
  seen.get("BUN_OPTIONS")?.add(process.execArgv.join(" "));
  return Object.fromEntries([...seen].map(([name, values]) => [name, [...values]]));
}
proxyVariablesInEffect();

/**
 * Why the current scope's fence refuses a request to `endpoint` made now, or `undefined` when
 * it allows it or there is none. The proxies are worked out here, on every call, from the
 * variables in effect. The one check before a request is sent.
 */
export function requestRefusal(endpoint: FenceEndpoint): string | undefined {
  const fence = currentLocality();
  if (fence === undefined) return undefined;
  return fenceRefusal(fence, withProxies(endpoint, proxyVariablesInEffect()));
}

/** Shared and mutable, like {@link InboundSlot}: the first context takes it. */
type ContinuesSlot = { readonly id: string; taken: boolean };

/**
 * Shared and mutable: the first context with no id of its own takes `id`. `fits` is
 * whether `id` is a canonical run id; one that is not is dropped, warned about once.
 */
type RunIdSlot = {
  readonly id: string;
  readonly fits: boolean;
  taken: boolean;
  warned: boolean;
  /** The profile-note lineage every context of this run shares, made on first ask. */
  people?: Map<string, "people">;
};

type RunFields = {
  readonly resumeScope?: string;
  readonly trigger?: Trigger;
  readonly workItem?: string;
  readonly continues?: ContinuesSlot;
  readonly subject?: string;
  readonly runId?: RunIdSlot;
  readonly redrives?: string;
  readonly locality?: LocalityFence;
  readonly peopleRule?: PeopleRule;
  readonly peopleRun?: () => boolean;
};

type AmbientStore = { readonly inbound?: InboundSlot; readonly run?: RunFields };

const AMBIENT_KEY = Symbol.for("@crewhaus/run-context/ambient");

function ambient(): AsyncLocalStorage<AmbientStore> {
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<AmbientStore>>;
  let store = holder[AMBIENT_KEY];
  if (store === undefined) {
    store = new AsyncLocalStorage<AmbientStore>();
    holder[AMBIENT_KEY] = store;
  }
  return store;
}

/**
 * Run `fn` in a scope whose run input is `entries`. The scope keeps the
 * current store's other fields and holds a fresh `{ entries, consumed: false }`
 * slot; the first `createRunContext` created inside it, at any depth of
 * awaits, takes the entries.
 */
export function withInboundContent<T>(entries: readonly InboundContent[], fn: () => T): T {
  const store = ambient();
  return store.run({ ...store.getStore(), inbound: { entries, consumed: false } }, fn);
}

/**
 * The current scope's entries, marking the scope consumed; `[]` when there is
 * no scope or a context already took them. `createRunContext` calls this once.
 */
export function takePendingInbound(): readonly InboundContent[] {
  const slot = ambient().getStore()?.inbound;
  if (slot === undefined || slot.consumed) return [];
  slot.consumed = true;
  return slot.entries;
}

/**
 * Run `fn` in a scope that names the run's lineage. The scope keeps the
 * current store's other fields, merges the outer scope's run fields under
 * `scope`'s, and keeps the outer `continues` slot by reference unless `scope`
 * names its own. Every context created inside, at any depth of awaits, takes
 * these fields for any its own options leave unset.
 */
export function runWithScope<T>(scope: RunScope, fn: () => T): T {
  const store = ambient();
  const current = store.getStore();
  const outer = current?.run;
  const run: RunFields = {
    ...outer,
    ...(scope.resumeScope !== undefined ? { resumeScope: scope.resumeScope } : {}),
    ...(scope.trigger !== undefined ? { trigger: scope.trigger } : {}),
    ...(scope.workItem !== undefined ? { workItem: scope.workItem } : {}),
    ...(scope.continues !== undefined ? { continues: { id: scope.continues, taken: false } } : {}),
    ...(scope.subject !== undefined ? { subject: scope.subject } : {}),
    ...(scope.redrives !== undefined ? { redrives: scope.redrives } : {}),
    // A nested fence only ever narrows the one around it.
    ...(scope.locality !== undefined
      ? { locality: intersectFences(outer?.locality, scope.locality) }
      : {}),
    // As does a nested rule: the one around it still holds.
    ...(scope.peopleRule !== undefined
      ? { peopleRule: bothRules(outer?.peopleRule, scope.peopleRule) }
      : {}),
    ...(scope.peopleRun !== undefined
      ? { peopleRun: eitherRun(outer?.peopleRun, scope.peopleRun) }
      : {}),
    ...(scope.runId !== undefined
      ? {
          runId: {
            id: scope.runId,
            fits: CANONICAL_RUN_ID_RE.test(scope.runId),
            taken: false,
            warned: false,
          },
        }
      : {}),
  };
  return store.run({ ...current, run }, fn);
}

/**
 * The subject the current scope names (`RunScope.subject`), or `undefined` with
 * none. Reading takes nothing: every caller in the scope sees the same subject.
 */
export function currentSubject(): string | undefined {
  return ambient().getStore()?.run?.subject;
}

/**
 * The approval whose parked call the current scope re-drives (`RunScope.redrives`), or
 * `undefined` with none. Reading takes nothing: every caller in the scope sees the same id.
 */
export function currentRedrive(): string | undefined {
  return ambient().getStore()?.run?.redrives;
}

/** The lineage a new context takes from the current scope. */
export type AmbientRun = {
  readonly resumeScope?: string;
  readonly trigger?: Trigger;
  readonly workItem?: string;
  readonly continues?: string;
};

/**
 * The current scope's run fields, taking its `continues` (the first caller
 * gets it, later ones do not); `{}` with no scope. `createRunContext` calls
 * this once.
 */
export function takeAmbientRun(): AmbientRun {
  const run = ambient().getStore()?.run;
  if (run === undefined) return {};
  const slot = run.continues;
  const continues = slot !== undefined && !slot.taken ? slot.id : undefined;
  if (slot !== undefined) slot.taken = true;
  return {
    ...(run.resumeScope !== undefined ? { resumeScope: run.resumeScope } : {}),
    ...(run.trigger !== undefined ? { trigger: run.trigger } : {}),
    ...(run.workItem !== undefined ? { workItem: run.workItem } : {}),
    ...(continues !== undefined ? { continues } : {}),
  };
}

/** What a context with no id of its own takes from the scope's run id. */
export type ScopeRunId =
  /** It is the run: the scope's id is its id. */
  | { readonly runId: string }
  /** The run already has its context: this one records it as its parent. */
  | { readonly parent: string }
  /** The scope named an id that is not one: dropped, warned about by this caller. */
  | { readonly dropped: true }
  | Record<string, never>;

/**
 * The profile-note lineage the scope's run shares among its contexts: the run's own and
 * the children created inside its scope. Absent with no scope run id. Read by
 * `createRunContext` for a context with no `runId` or `parent` of its own.
 */
export function scopePeopleLineage(): Map<string, "people"> | undefined {
  const slot = ambient().getStore()?.run?.runId;
  if (slot === undefined || !slot.fits) return undefined;
  slot.people ??= new Map();
  return slot.people;
}

/**
 * The scope's run id for a context created with neither a `runId` nor a `parent`: the
 * first such caller gets it as its id, later ones as their parent. A scope id that is not
 * a canonical run id answers `dropped` once, and nothing after; `{}` with no scope id.
 * `createRunContext` calls this once, and only for such a context.
 */
export function takeScopeRunId(): ScopeRunId {
  const slot = ambient().getStore()?.run?.runId;
  if (slot === undefined) return {};
  if (!slot.fits) {
    if (slot.warned) return {};
    slot.warned = true;
    return { dropped: true };
  }
  if (slot.taken) return { parent: slot.id };
  slot.taken = true;
  return { runId: slot.id };
}
