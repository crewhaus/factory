/**
 * Home's area slots: what each area hands Home to run while it runs and to serve its
 * versioned-API operations. One entry per area, in the order the contract composes them.
 * An area's first change uncomments its own lines and nothing else; each placeholder sits
 * between blank lines so two areas editing their own lines never conflict. Keep the blanks.
 *
 * Only the slots something iterates are here: the sweeps Home's tick runs, the receivers
 * its ingress listener answers for, handlers by operation id, ref resolvers by ref kind,
 * capability providers, the projections Home's projector keeps and the sources a
 * harness's event stream follows. Home's boot refuses a composition with a sweep named
 * twice or run more often than once a second; a receiver whose provider is named twice or
 * is not a provider name, whose origin is not a `TrustOrigin`, whose `via` is not a
 * receipt door or whose kind is not a receipt kind; a handler for an operation no module
 * declares, a handler or a ref kind registered twice, or an area with no module; a
 * projection named twice or with a name the index already takes; and a stream source that
 * is not a cursor source, is registered twice, or keeps its records outside the harness
 * (`homeCompositionProblems`).
 */
import { isAbsolute, join, relative, resolve } from "node:path";
import { AREA_MODULES, CURSOR_SOURCES, OPERATIONS } from "@crewhaus/control-contract";
import { isProjectionName } from "@crewhaus/control-records";
import { CORE_PROJECTIONS, type Projection } from "@crewhaus/control-service";
import { type Receiver, receiverProblems } from "../ingress";
import type { Sweep } from "../scheduler-host";
import { CORE_SWEEPS, type HomePorts } from "../sweeps";
import { ACCESS_HANDLERS } from "./access-ops";
import { HOME_ATTENTION } from "./attention";
import { COMMAND_HANDLERS } from "./commands";
import { HOME_COMPILER } from "./compiler";
import type { CapabilityProvider, RefResolver, V1Handler } from "./context";
import { CONTROL_HANDLERS } from "./controls";
import { CREATION_HANDLERS } from "./creation";
import { SESSION_REF_RESOLVERS } from "./creation-sessions";
import { DECISION_HANDLERS } from "./decisions";
import { HOME_DELEGATION } from "./delegations";
import { DEPLOYMENT_HANDLERS } from "./deployments";
import { DEVICE_HANDLERS } from "./device";
import { CORE_STREAM_SOURCES, type StreamSourceDecl } from "./event-map";
import { EVENT_HANDLERS } from "./events";
import { HARNESS_HANDLERS } from "./harnesses";
import { HOME_HOME } from "./home";
import { HOME_INSPECTION } from "./inspect";
import { HOME_INTEGRATIONS } from "./integrations";
import { HOME_KNOWLEDGE } from "./knowledge";
import { CORE_REF_RESOLVERS, META_HANDLERS } from "./meta";
import { PROJECT_HANDLERS, PROJECT_REF_RESOLVERS } from "./project";
import { PROJECT_STREAM_SOURCE } from "./project-events";
import { HOME_QUALITY } from "./quality";
import { REHEARSAL_HANDLERS, REHEARSAL_REF_RESOLVERS, REHEARSAL_STREAM_SOURCE } from "./rehearsals";
import { RULE_HANDLERS } from "./rules";
import { RUN_HANDLERS } from "./runs";
import { HOME_RUNTIME } from "./work";

export type HomeAreaRuntime = {
  readonly area: string;
  /** What Home's tick runs for this area, in order. */
  readonly sweeps?: readonly Sweep<HomePorts>[];
  /** The deliveries this area receives on Home's ingress listener. */
  readonly receivers?: readonly Receiver[];
  /** The operations this area serves, by operation id. */
  readonly handlers?: Readonly<Record<string, V1Handler>>;
  /** What `refs.resolve` answers for the ref kinds this area owns. */
  readonly refResolvers?: Readonly<Record<string, RefResolver>>;
  /** Capability keys this area answers for a harness. */
  readonly capabilityProviders?: readonly CapabilityProvider[];
  /** The read models Home's projector keeps for this area, one file per harness each. */
  readonly projections?: readonly Projection<unknown>[];
  /** The sources a harness's event stream follows for this area, by cursor source name. */
  readonly streamSources?: readonly StreamSourceDecl[];
};

/** The core's own entry: Home's control core, first. */
export const HOME_CORE: HomeAreaRuntime = {
  area: "core",
  sweeps: CORE_SWEEPS,
  handlers: {
    ...META_HANDLERS,
    ...HARNESS_HANDLERS,
    ...DEPLOYMENT_HANDLERS,
    ...CONTROL_HANDLERS,
    ...DECISION_HANDLERS,
    ...RULE_HANDLERS,
    ...COMMAND_HANDLERS,
    ...ACCESS_HANDLERS,
    ...DEVICE_HANDLERS,
    ...RUN_HANDLERS,
    ...EVENT_HANDLERS,
  },
  refResolvers: CORE_REF_RESOLVERS,
  projections: CORE_PROJECTIONS,
  streamSources: CORE_STREAM_SOURCES,
};

/**
 * The creation area's entry: creation sessions, a harness's spec, repository connections and
 * the project record.
 */
export const HOME_CREATION: HomeAreaRuntime = {
  area: "creation",
  handlers: { ...CREATION_HANDLERS, ...PROJECT_HANDLERS, ...REHEARSAL_HANDLERS },
  refResolvers: {
    ...PROJECT_REF_RESOLVERS,
    ...SESSION_REF_RESOLVERS,
    ...REHEARSAL_REF_RESOLVERS,
  },
  streamSources: [PROJECT_STREAM_SOURCE, REHEARSAL_STREAM_SOURCE],
};

export const HOME_AREAS: readonly HomeAreaRuntime[] = [
  HOME_CORE,

  HOME_ATTENTION,

  HOME_COMPILER,

  HOME_CREATION,

  HOME_DELEGATION,

  HOME_HOME,

  HOME_INSPECTION,

  HOME_INTEGRATIONS,

  HOME_KNOWLEDGE,

  // HOME_PEOPLE,

  HOME_QUALITY,

  HOME_RUNTIME,

  // HOME_VERIFICATION,
];

/** The shortest period a sweep may run at. */
export const MIN_SWEEP_EVERY_MS = 1000;

/** Every sweep, flattened in composition order. */
export function sweepsOf(areas: readonly HomeAreaRuntime[]): readonly Sweep<HomePorts>[] {
  return areas.flatMap((area) => area.sweeps ?? []);
}

/** Every receiver, flattened in composition order. */
export function receiversOf(areas: readonly HomeAreaRuntime[]): readonly Receiver[] {
  return areas.flatMap((area) => area.receivers ?? []);
}

/**
 * The operations declared and not served yet, each with a plain reason. The router answers
 * each with 501 `unsupported` (`reason: "not_served"`), never a silent 404. An area's
 * change that serves one deletes its line.
 */
export const V1_NOT_SERVED: Readonly<Record<string, string>> = {
  "people.vault.setup": "People profiles are not served through the API yet.",
  "people.vault.get": "People profiles are not served through the API yet.",
  "people.vault.rotate": "People profiles are not served through the API yet.",
  "people.persons.list": "People profiles are not served through the API yet.",
  "people.persons.create": "People profiles are not served through the API yet.",
  "people.persons.get": "People profiles are not served through the API yet.",
  "people.persons.update": "People profiles are not served through the API yet.",
  "people.claims.list": "People profiles are not served through the API yet.",
  "people.claims.create": "People profiles are not served through the API yet.",
  "people.claims.revise": "People profiles are not served through the API yet.",
  "people.claims.review": "People profiles are not served through the API yet.",
  "people.review.list": "People profiles are not served through the API yet.",
  "people.exports.preview": "People profiles are not served through the API yet.",
  "people.exports.create": "People profiles are not served through the API yet.",
  "people.activity.list": "People profiles are not served through the API yet.",
  "people.grants.list": "People profiles are not served through the API yet.",
  "people.grants.create": "People profiles are not served through the API yet.",
  "people.grants.revoke": "People profiles are not served through the API yet.",
  "people.erasure.plan": "People profiles are not served through the API yet.",
  "people.erasure.run": "People profiles are not served through the API yet.",
};

/**
 * The operations Home answers before authentication, on the sign-in routes: served by
 * their sign-in row, never by a handler here.
 */
export const SIGN_IN_OPERATIONS: readonly string[] = [
  "auth.challenge",
  "auth.session",
  "auth.exchange",
  "auth.acceptInvite",
  "auth.refresh",
  "auth.signOut",
  "auth.device.start",
  "auth.device.poll",
];

/** Every operation's handler, flattened in composition order. */
export function handlersOf(areas: readonly HomeAreaRuntime[]): ReadonlyMap<string, V1Handler> {
  const out = new Map<string, V1Handler>();
  for (const area of areas) {
    for (const [id, handler] of Object.entries(area.handlers ?? {})) {
      if (!out.has(id)) out.set(id, handler);
    }
  }
  return out;
}

/** Every ref kind's resolver, flattened in composition order. */
export function refResolversOf(
  areas: readonly HomeAreaRuntime[],
): ReadonlyMap<string, RefResolver> {
  const out = new Map<string, RefResolver>();
  for (const area of areas) {
    for (const [kind, resolver] of Object.entries(area.refResolvers ?? {})) {
      if (!out.has(kind)) out.set(kind, resolver);
    }
  }
  return out;
}

/** Every projection, with the area that registered it, in composition order. */
export function projectionsOf(
  areas: readonly HomeAreaRuntime[],
): ReadonlyArray<{ readonly area: string; readonly projection: Projection<unknown> }> {
  return areas.flatMap((area) =>
    (area.projections ?? []).map((projection) => ({ area: area.area, projection })),
  );
}

/** Every stream source, in composition order. */
export function streamSourcesOf(areas: readonly HomeAreaRuntime[]): readonly StreamSourceDecl[] {
  return areas.flatMap((area) => area.streamSources ?? []);
}

/** A harness directory no source may escape, for the containment check. */
const SAMPLE_HARNESS = resolve("/", "sample-harness");

/** Why a source's records would land outside its harness, or `undefined`. */
function sourceEscape(decl: StreamSourceDecl): string | undefined {
  let source: ReturnType<StreamSourceDecl["source"]>;
  try {
    source = decl.source(SAMPLE_HARNESS);
  } catch (err) {
    return `cannot be placed: ${(err as Error).message}`;
  }
  const records = "file" in source.records ? source.records.file : source.records.dir;
  if (isAbsolute(records)) return "names its records by an absolute path";
  const rel = relative(SAMPLE_HARNESS, resolve(join(source.root, records)));
  const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  return inside ? undefined : "keeps its records outside the harness";
}

/** Every capability provider, in composition order. */
export function capabilityProvidersOf(
  areas: readonly HomeAreaRuntime[],
): readonly CapabilityProvider[] {
  return areas.flatMap((area) => area.capabilityProviders ?? []);
}

/**
 * What is wrong with a composition, one line per problem: a sweep named twice or run more
 * often than {@link MIN_SWEEP_EVERY_MS}; every receiver problem (`receiverProblems`); a
 * handler for an operation no module declares; a handler, a ref kind or a capability key
 * registered twice; an area no module names; a not-served entry for an operation that
 * has a handler; a projection registered twice or named like a name the index takes
 * (`fleet-changes`, `fleet`, `refs`, a harness id); and a stream source registered twice,
 * not a cursor source, or keeping its records outside a sample harness directory.
 */
export function homeCompositionProblems(areas: readonly HomeAreaRuntime[]): readonly string[] {
  const problems: string[] = [];
  const sweeps = new Map<string, string>();
  for (const area of areas) {
    for (const sweep of area.sweeps ?? []) {
      const first = sweeps.get(sweep.name);
      if (first !== undefined) {
        problems.push(
          `sweep "${sweep.name}" registered twice (areas "${first}" and "${area.area}")`,
        );
      } else {
        sweeps.set(sweep.name, area.area);
      }
      if (!Number.isFinite(sweep.everyMs) || sweep.everyMs < MIN_SWEEP_EVERY_MS) {
        problems.push(
          `sweep "${sweep.name}" runs every ${sweep.everyMs} ms, more often than once a second (area "${area.area}")`,
        );
      }
    }
  }
  problems.push(
    ...receiverProblems(
      areas.flatMap((area) =>
        (area.receivers ?? []).map((receiver) => ({ area: area.area, receiver })),
      ),
    ),
  );
  const known = new Set<string>(AREA_MODULES.map((module) => module.area));
  const operations = new Set(OPERATIONS.map((op) => op.id));
  const kinds = new Set<string>(
    AREA_MODULES.flatMap((module) => module.refKinds.map((k) => k.kind as string)),
  );
  const handlers = new Map<string, string>();
  const resolvers = new Map<string, string>();
  const capabilities = new Map<string, string>();
  const projections = new Map<string, string>();
  const sources = new Map<string, string>();
  for (const area of areas) {
    if (!known.has(area.area)) problems.push(`area "${area.area}" has no module`);
    for (const id of Object.keys(area.handlers ?? {})) {
      if (!operations.has(id))
        problems.push(`handler for unknown operation "${id}" (area "${area.area}")`);
      const first = handlers.get(id);
      if (first !== undefined) {
        problems.push(`handler for "${id}" registered twice (areas "${first}" and "${area.area}")`);
      } else {
        handlers.set(id, area.area);
      }
      if (Object.hasOwn(V1_NOT_SERVED, id))
        problems.push(`"${id}" is served and listed as not served`);
    }
    for (const kind of Object.keys(area.refResolvers ?? {})) {
      if (!kinds.has(kind))
        problems.push(`resolver for unknown ref kind "${kind}" (area "${area.area}")`);
      const first = resolvers.get(kind);
      if (first !== undefined) {
        problems.push(
          `resolver for "${kind}" registered twice (areas "${first}" and "${area.area}")`,
        );
      } else {
        resolvers.set(kind, area.area);
      }
    }
    for (const provider of area.capabilityProviders ?? []) {
      const first = capabilities.get(provider.key);
      if (first !== undefined) {
        problems.push(
          `capability "${provider.key}" registered twice (areas "${first}" and "${area.area}")`,
        );
      } else {
        capabilities.set(provider.key, area.area);
      }
    }
    for (const projection of area.projections ?? []) {
      if (!isProjectionName(projection.name)) {
        problems.push(
          `projection "${projection.name}" is not a name a projection may take (area "${area.area}")`,
        );
      }
      const first = projections.get(projection.name);
      if (first !== undefined) {
        problems.push(
          `projection "${projection.name}" registered twice (areas "${first}" and "${area.area}")`,
        );
      } else {
        projections.set(projection.name, area.area);
      }
    }
    for (const decl of area.streamSources ?? []) {
      if (!(CURSOR_SOURCES as readonly string[]).includes(decl.name)) {
        problems.push(`stream source "${decl.name}" is not a cursor source (area "${area.area}")`);
      }
      const first = sources.get(decl.name);
      if (first !== undefined) {
        problems.push(
          `stream source "${decl.name}" registered twice (areas "${first}" and "${area.area}")`,
        );
      } else {
        sources.set(decl.name, area.area);
      }
      const outside = sourceEscape(decl);
      if (outside !== undefined) {
        problems.push(`stream source "${decl.name}" ${outside} (area "${area.area}")`);
      }
    }
  }
  return problems;
}
