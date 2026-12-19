/**
 * Creation sessions through the API (#515): `creation.*`. Home and `crewhaus create` call the
 * same engine functions over the same records, under the same session lease, so neither can
 * interleave with the other.
 *
 * - Reads fold the session's records and write nothing. A session the caller may not see
 *   answers the same 404 as one that does not exist.
 * - Every change is one receipted command in Home's own ledger. Discovery, and reading with a
 *   model, run as jobs that end the receipt; everything else ends with the answer.
 * - A place on Home's computer (a folder, the demo checkout, how many folders Home looks in)
 *   reaches only a caller who manages Home's harnesses.
 * - Nothing a model or a source said is ever a setting here: generation is the engine's.
 */
import { join } from "node:path";
import { type AccessSnapshotRead, readModelConnection } from "@crewhaus/access-control";
import {
  type CommandReceipt,
  type CreationAgreementRequest,
  type CreationAnswerRequest,
  type CreationCleanupRequest,
  type CreationGenerateRequest,
  type CreationIntentRequest,
  type CreationSourceRequest,
  type CreationStartRequest,
  type ErrorCode,
  isId,
  mintId,
} from "@crewhaus/control-contract";
import { foldConnections, readSubjects } from "@crewhaus/control-records";
import { fileAgreementApproval, outcomeOf } from "@crewhaus/control-service";
import {
  REFLECTION_RELEASED,
  type SessionViewer,
  catalogView,
  generateHarness,
  harnessFolderFor,
  maySeeSession,
  plannedGeneration,
  plannedName,
  reflectionView,
  resourceId,
  resourceView,
  sessionSummary,
  sessionView,
  shapeTemplate,
} from "@crewhaus/creation-engine";
import {
  type AgreementDraft,
  SessionError,
  type SessionHead,
  type SourceAdd,
  addToTray,
  answerQuestion,
  cancelSession,
  cleanup,
  cleanupPlan,
  editAgreement,
  editIntent,
  leaveOut,
  listSessions,
  openSession,
  pathReconcilers,
  readSession,
  readSources,
  registryReconciler,
  resume,
  runCreationJob,
  sessionExists,
  uploadToTray,
} from "@crewhaus/creation-engine/session";
import { type RequestAccess, currentRequestAccess, isOwnerCaller } from "../access";
import { REGISTRY_MANAGE, REGISTRY_PATHS_NOTE, gateOnboarding } from "../onboarding";
import { placeholderIssues } from "../spec-edit";
import type { RefResolver, V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { fleetSnapshot } from "./lists";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";

/** Where Home keeps its creation sessions. */
export const creationRootOf = (hangarRoot: string): string => join(hangarRoot, "creation");

const rootOf = (ctx: V1Context): string => creationRootOf(ctx.deps.hangarRoot);

/** What a caller who may not see folders is told, with what would show them. */
const HIDDEN = { note: REGISTRY_PATHS_NOTE, needs: REGISTRY_MANAGE } as const;

/** A request's caller as the engine's view judges them. */
export function sessionViewerOf(access: RequestAccess, read: AccessSnapshotRead): SessionViewer {
  const { caller } = access;
  const token = caller.via === "service" || caller.via === "scoped";
  const credential =
    caller.actor !== null && "credential" in caller.actor ? caller.actor.credential : undefined;
  return {
    ...(caller.actor !== null && isId("prn", caller.principal) ? { actor: caller.principal } : {}),
    // A token with no credential on record started nothing, so it sees nothing.
    ...(token ? { credential: credential ?? "" } : {}),
    managesHome: !token && access.authorize("home.settings.manage").allow,
    managesRegistry: access.authorize(REGISTRY_MANAGE).allow,
    owner: !token && isOwnerCaller(caller, read),
  };
}

const viewerOf = (ctx: V1Context): SessionViewer =>
  sessionViewerOf(ctx.access, ctx.deps.home.signIn.snapshot());

/**
 * Whether the current request may see a session, for a list that names one by its id.
 *
 * First consumer: `GET /api/jobs`, for a session's own jobs.
 */
export function sessionVisibleToRequest(
  hangarRoot: string,
  crs: string,
  read: AccessSnapshotRead,
): boolean {
  const access = currentRequestAccess();
  const root = creationRootOf(hangarRoot);
  if (access === undefined || !sessionExists(root, crs)) return false;
  try {
    return maySeeSession(readSession(root, crs).head, sessionViewerOf(access, read));
  } catch {
    return false;
  }
}

const MISSING = () =>
  new V1Error({
    status: 404,
    code: "not_found",
    reason: "session_unknown",
    message: "No setup has that id here.",
    verb: "crewhaus create list",
  });

type Located = { readonly crs: string; readonly head: SessionHead; readonly viewer: SessionViewer };

/** The session `{crs}` names, for a caller who may see it; otherwise one 404 for every reason. */
function sessionOf(ctx: V1Context, crs = ctx.params["crs"] ?? ""): Located {
  const viewer = viewerOf(ctx);
  if (!sessionExists(rootOf(ctx), crs)) throw MISSING();
  let head: SessionHead;
  try {
    head = readSession(rootOf(ctx), crs).head;
  } catch {
    throw MISSING();
  }
  if (!maySeeSession(head, viewer)) throw MISSING();
  return { crs, head, viewer };
}

const REFUSALS: Readonly<
  Record<SessionError["code"], { readonly status: number; readonly code: ErrorCode }>
> = {
  not_found: { status: 404, code: "not_found" },
  invalid: { status: 400, code: "invalid" },
  too_large: { status: 413, code: "invalid" },
  conflict: { status: 409, code: "conflict" },
  illegal: { status: 409, code: "conflict" },
  busy: { status: 503, code: "unavailable" },
  unavailable: { status: 503, code: "unavailable" },
};

/** How long a caller waits before trying a session that is being changed again. */
const BUSY_RETRY_MS = 2_000;

function sessionRefusal(err: SessionError): V1Error {
  const { status, code } = REFUSALS[err.code];
  return new V1Error({
    status,
    code,
    reason: `session_${err.code}`,
    message: err.message,
    ...(err.code === "busy" ? { retryAfterMs: BUSY_RETRY_MS } : {}),
  });
}

type Extra = Readonly<Record<string, unknown>>;
type Ended = { readonly extra: Extra } | { readonly refused: V1Error };

/** What a repeated command answers beside its receipt: the session, and what it made since. */
function replayExtra(ctx: V1Context, crs: string | undefined): Extra {
  if (crs === undefined || !sessionExists(rootOf(ctx), crs)) return {};
  const { head } = readSession(rootOf(ctx), crs);
  return {
    session: crs,
    ...(typeof head.harness?.id === "string" ? { harness: head.harness.id } : {}),
    ...(head.approval !== undefined ? { decision: head.approval } : {}),
  };
}

const refOf = (crs: string): string => `home/creation/${crs}`;

/** The session a start's receipt names, for a repeat of it. */
function startedIn(receipt: CommandReceipt): string | undefined {
  const ref = receipt.effects?.find((e) => e.kind === "creation")?.ref;
  return ref?.startsWith("home/creation/") ? ref.slice("home/creation/".length) : undefined;
}

/**
 * Run one change as a receipted command: a refusal of the engine ends the receipt rejected
 * and is answered in its own words, with the receipt beside it.
 */
async function act(
  ctx: V1Context,
  crs: string | undefined,
  run: (receipt: CommandReceipt) => Extra | Promise<Extra>,
  /** A job ends the receipt, so this leaves it open. */
  open = false,
) {
  const command = {
    ...(crs !== undefined ? { target: refOf(crs) } : {}),
    ledger: "workspace" as const,
  };
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) {
    return acceptedAnswer(replay, replayExtra(ctx, crs ?? startedIn(replay.receipt)));
  }
  const submitted = await submitCommand<Ended>(ctx, {
    ...command,
    effect: async (receipt) => {
      try {
        const extra = await run(receipt);
        const made = crs ?? (extra["session"] as string | undefined);
        return {
          ...(open
            ? {}
            : {
                settle: {
                  state: "succeeded" as const,
                  effects: [
                    {
                      kind: "creation",
                      ...(made !== undefined ? { ref: refOf(made) } : {}),
                      status: "done" as const,
                    },
                  ],
                },
              }),
          value: { extra },
        };
      } catch (err) {
        const refused =
          err instanceof V1Error
            ? err
            : err instanceof SessionError
              ? sessionRefusal(err)
              : undefined;
        if (refused === undefined) throw err;
        return {
          settle: {
            state: "rejected" as const,
            outcome: outcomeOf(refused.input.code as ErrorCode),
          },
          value: { refused },
        };
      }
    },
  });
  const value = submitted.value;
  if (value !== undefined && "refused" in value) {
    const { input } = value.refused;
    throw new V1Error({
      ...input,
      details: { ...(input.details ?? {}), receipt: submitted.receipt },
    });
  }
  return acceptedAnswer(submitted, {
    ...(crs !== undefined ? { session: crs } : {}),
    ...(value?.extra ?? (crs !== undefined ? replayExtra(ctx, crs) : {})),
  });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Home's model connection as a reader hears it: `provider/model`, or none. */
function modelOf(ctx: V1Context): string | null {
  const read = readModelConnection(ctx.deps.hangarRoot);
  return read.state === "set" ? `${read.connection.provider}/${read.connection.model}` : null;
}

const catalog: V1Handler = async (ctx) => {
  const { managesRegistry } = viewerOf(ctx);
  const places = ctx.deps.creationPlaces;
  const gated = gateOnboarding(
    {
      harnessCount: 0,
      completedAt: null,
      scanRootCount: () => places?.scanRootCount() ?? 0,
      suggestions: () => [],
      demo: () =>
        places?.demo() ?? {
          available: false,
          source: null,
          starters: [],
          reason: "This Home offers no example harnesses.",
          remedy: null,
        },
    },
    managesRegistry,
  );
  return {
    status: 200,
    body: {
      ...catalogView(),
      reflection: reflectionView(modelOf(ctx)),
      demo: gated.demo,
      registry: (await places?.templates?.()) ?? [],
      scanRootCount: gated.scanRootCount,
      note: gated.note,
      ...(gated.needs !== undefined ? { needs: gated.needs } : {}),
    },
  };
};

const list: V1Handler = async (ctx) => {
  const limit = ctx.query["limit"] === undefined ? 50 : Number(ctx.query["limit"]);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 || ctx.query["cursor"] !== undefined) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: ctx.query["cursor"] !== undefined ? "cursor" : "limit",
      message: "limit is 1 to 500; this list is one page and takes no cursor.",
    });
  }
  const viewer = viewerOf(ctx);
  const seen = listSessions(rootOf(ctx)).filter((head) => maySeeSession(head, viewer));
  const items = seen.slice(0, limit).map((head) => sessionSummary(rootOf(ctx), head, viewer));
  return {
    status: 200,
    body: {
      items,
      snapshotAt: fleetSnapshot(0),
      ...(seen.length > limit
        ? { truncated: { reason: "page_limit", verb: "crewhaus create list" } }
        : {}),
      ...(items.length === 0
        ? { empty: { reason: "no-data", remedy: "Nothing is being set up. Start one in Home." } }
        : {}),
    },
  };
};

const get: V1Handler = async (ctx) => {
  const { crs, viewer } = sessionOf(ctx);
  const session = sessionView(rootOf(ctx), crs, viewer, { model: modelOf(ctx), hidden: HIDDEN });
  return { status: 200, body: { session } };
};

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

const start: V1Handler = async (ctx) => {
  const body = ctx.body as CreationStartRequest;
  if ((body.outcome === undefined) === (body.template === undefined)) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "Start from what you want help with, or from a shape. Give one of them.",
      details: { field: "outcome" },
    });
  }
  if (body.template !== undefined && shapeTemplate(body.template) === undefined) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "There is no shape with that name.",
      verb: "crewhaus create catalog",
      details: { field: "template" },
    });
  }
  const viewer = viewerOf(ctx);
  return act(ctx, undefined, (receipt) => {
    const crs = mintId("crs", { now: ctx.deps.now() });
    openSession({
      root: rootOf(ctx),
      crs,
      cmd: receipt.id,
      outcome: body.outcome ?? null,
      createdBy: receipt.actor,
      ...(viewer.credential !== undefined && viewer.credential !== ""
        ? { credential: viewer.credential }
        : {}),
      from: body.from ?? "home",
      ...(body.template !== undefined ? { template: body.template } : {}),
      now: () => new Date(ctx.deps.now()),
    });
    return { session: crs };
  });
};

/** The name a repository is read under when the caller gives none: its own, made a plain word. */
function sourceName(repo: string): string {
  const name = (repo.split("/").pop() ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "")
    .slice(0, 40);
  return name === "" ? "project" : name;
}

/** The connection a source names, as the tray keeps it: one Home still holds. */
function connectionSource(ctx: V1Context, con: string, name: string | undefined): SourceAdd {
  const fold = foldConnections(ctx.deps.hangarRoot, { cap: Number.MAX_SAFE_INTEGER });
  const found = fold.ok ? fold.connections.find((c) => c.id === con) : undefined;
  const subjects = readSubjects(ctx.deps.hangarRoot);
  const subject = subjects.state === "present" ? subjects.subjects[con] : undefined;
  const target = subject?.repo ?? subject?.path;
  if (found === undefined || target === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "connection_unknown",
      message: "No connection has that id.",
      verb: "crewhaus repo list",
    });
  }
  return {
    kind: "repo",
    connection: con,
    binding: name ?? sourceName(target),
    provider: found.provider,
    target,
  };
}

const addSource: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const body = ctx.body as CreationSourceRequest;
  const given = [body.connection, body.path, body.url].filter((v) => v !== undefined);
  if (given.length !== 1) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "Give one source at a time: a connection, a folder or a link.",
    });
  }
  const add: SourceAdd =
    body.connection !== undefined
      ? connectionSource(ctx, body.connection, body.name)
      : body.path !== undefined
        ? { kind: "path", path: body.path }
        : { kind: "url", url: body.url as string };
  return act(ctx, crs, (receipt) => ({
    source: addToTray(rootOf(ctx), crs, add, { cmd: receipt.id }).id,
  }));
};

const excludeSource: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  return act(ctx, crs, () => ({
    source: leaveOut(rootOf(ctx), crs, ctx.params["csrc"] ?? "").id,
  }));
};

const addFile: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const bytes = ctx.raw ?? new Uint8Array(0);
  const name = String(ctx.body["name"]);
  return act(ctx, crs, (receipt) => ({
    source: uploadToTray(rootOf(ctx), crs, { name, bytes }, { cmd: receipt.id }).id,
  }));
};

/** Queue one of the session's jobs; it ends the receipt when it ends. */
function queued(
  ctx: V1Context,
  crs: string,
  kind: "creation-discover" | "creation-fetch" | "creation-reflect",
) {
  const submit = ctx.deps.submitCreationJob;
  if (submit === undefined) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "no_jobs",
      message: "This Home starts no jobs, so it cannot read your sources.",
      verb: `crewhaus create ${kind === "creation-reflect" ? "reflect" : "discover"} ${crs}`,
    });
  }
  return act(
    ctx,
    crs,
    (receipt) => {
      try {
        submit(
          { kind, crs, needs: [REGISTRY_MANAGE] },
          { commandId: receipt.id, by: receipt.actor },
        );
      } catch (err) {
        throw new V1Error({
          status: 409,
          code: "conflict",
          reason: "job_refused",
          message: `That could not be queued: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return {};
    },
    true,
  );
}

const discover: V1Handler = async (ctx) => {
  const { crs, head } = sessionOf(ctx);
  const included = readSources(rootOf(ctx), crs).filter((s) => s.included);
  if (head.state !== "open" || included.length === 0) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "nothing_to_read",
      message:
        head.state !== "open"
          ? "This setup is finished, so nothing more is read."
          : "Add a repository, a folder, a link or a file first, or go on to the questions.",
    });
  }
  const links = included.every((s) => s.kind === "url");
  return queued(ctx, crs, links ? "creation-fetch" : "creation-discover");
};

const reflect: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  if (REFLECTION_RELEASED && modelOf(ctx) !== null) return queued(ctx, crs, "creation-reflect");
  // With no model to ask, the same step answers the fixed questions and calls nothing.
  return act(ctx, crs, async (receipt) => {
    await runCreationJob(rootOf(ctx), crs, "reflect", {
      env: {},
      by: receipt.actor,
      cmd: receipt.id,
    });
    return {};
  });
};

const editIntentHandler: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const { expectedRev, edits } = ctx.body as CreationIntentRequest;
  return act(ctx, crs, () => ({ rev: editIntent(rootOf(ctx), crs, edits, { expectedRev }).rev }));
};

const answer: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const body = ctx.body as CreationAnswerRequest;
  if ([body.choice, body.text, body.unknown].filter((v) => v !== undefined).length !== 1) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "Give a choice, a text, or say you do not know.",
    });
  }
  return act(ctx, crs, () => ({
    rev: answerQuestion(rootOf(ctx), crs, ctx.params["q"] ?? "", body).rev,
  }));
};

const agree: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const { expectedRev, ...draft } = ctx.body as CreationAgreementRequest;
  return act(ctx, crs, (receipt) => ({
    rev: editAgreement(rootOf(ctx), crs, draft as AgreementDraft, {
      expectedRev,
      cmd: receipt.id,
    }).rev,
  }));
};

/** The folder a new harness goes in: the one asked for, or one named for it in Home's folder. */
function folderFor(ctx: V1Context, head: SessionHead, owner: boolean): string | undefined {
  const asked = (ctx.body as CreationGenerateRequest).dir;
  if (asked !== undefined) return asked;
  const parent = ctx.deps.creationPlaces?.harnessParent;
  const plan = plannedGeneration(rootOf(ctx), head, owner);
  return parent === undefined || plan === undefined
    ? undefined
    : harnessFolderFor(parent, plannedName(plan));
}

const generate: V1Handler = async (ctx) => {
  const { crs, head, viewer } = sessionOf(ctx);
  const dir = folderFor(ctx, head, viewer.owner);
  return act(ctx, crs, async (receipt) => {
    const made = await generateHarness(rootOf(ctx), crs, {
      ...(dir !== undefined ? { dir } : {}),
      owner: viewer.owner,
      registry: ctx.deps.registry,
      check: (yaml) => placeholderIssues(undefined, yaml),
      fileApproval: ({ harnessDir, bindingDigest, ...subject }) =>
        fileAgreementApproval(harnessDir, {
          subject,
          bindingDigest,
          proposedBy: receipt.actor,
          now: ctx.deps.now(),
        }),
      cmd: receipt.id,
    });
    if (!made.ok) {
      const [first] = made.issues;
      throw new V1Error({
        status: made.code === "exists" ? 409 : 422,
        code: made.code === "exists" ? "conflict" : "invalid",
        reason: made.code === "exists" ? "spec_exists" : made.code,
        message:
          made.code === "exists"
            ? "That folder already holds a harness. Pick another one."
            : (first?.message ?? "These answers do not make a valid harness yet."),
        details: { issues: made.issues },
      });
    }
    await recordOnHarness(ctx, crs, made.harness, receipt);
    return {
      harness: made.harness.id,
      ...(made.decision !== undefined ? { decision: made.decision } : {}),
    };
  });
};

/**
 * The same command in the new harness's own history, so what made it is found there too. It is
 * already made: a ledger that cannot be written warns and changes nothing.
 */
async function recordOnHarness(
  ctx: V1Context,
  crs: string,
  harness: { readonly id: string; readonly dir: string },
  receipt: CommandReceipt,
): Promise<void> {
  try {
    await ctx.deps.control.commands.submit(
      {
        kind: "creation.generate",
        ...(ctx.actor !== undefined ? { actor: ctx.actor } : {}),
        target: `home/harness/${harness.id}`,
        ledger: { harness: harness.dir },
        via: ctx.via,
        body: { from: receipt.id },
        params: { crs },
      },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
  } catch (err) {
    ctx.deps.onWarn(
      `hangar-server: the new harness's history was not written: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const resumeSession: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  return act(ctx, crs, async () => {
    const plan = await resume(rootOf(ctx), crs, [
      ...pathReconcilers(),
      registryReconciler(ctx.deps.registry),
    ]);
    return { retry: plan.retry };
  });
};

const cancel: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  return act(ctx, crs, (receipt) => {
    cancelSession(rootOf(ctx), crs, { cmd: receipt.id });
    return {};
  });
};

const cleanUp: V1Handler = async (ctx) => {
  const { crs, viewer } = sessionOf(ctx);
  const { dryRun = true, resources, confirmName } = ctx.body as CreationCleanupRequest;
  const plan = cleanupPlan(rootOf(ctx), crs).filter(
    (item) => resources === undefined || resources.includes(resourceId(item)),
  );
  return act(ctx, crs, async () => {
    const done = await cleanup(rootOf(ctx), crs, plan, {
      confirm: !dryRun,
      ...(confirmName !== undefined ? { confirmName } : {}),
      unregister: (named) => {
        const entry = ctx.deps.registry.get(named);
        if (entry !== undefined) ctx.deps.registry.remove(entry.id);
      },
    });
    return {
      dryRun: done.dryRun,
      removed: done.removed.map((item) => resourceView(item, viewer)),
      kept: done.kept.map(({ item, why }) => resourceView(item, viewer, why)),
    };
  });
};

/** What `refs.resolve` answers for `home/creation/<crs>`: the session, to who may see it. */
const resolveSession: RefResolver = async (ctx, ref) => {
  const { crs, head } = sessionOf(ctx, ref.id);
  return {
    status: 200,
    body: {
      kind: "creation",
      href: `/#/harnesses/new?session=${crs}`,
      rev: String(head.rev),
      summary: `A harness being set up, ${head.state}`,
    },
  };
};

export const SESSION_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "creation.catalog": catalog,
  "creation.list": list,
  "creation.start": start,
  "creation.get": get,
  "creation.sources.add": addSource,
  "creation.sources.exclude": excludeSource,
  "creation.uploads.add": addFile,
  "creation.discover": discover,
  "creation.reflect": reflect,
  "creation.intent.edit": editIntentHandler,
  "creation.answer": answer,
  "creation.agreement.edit": agree,
  "creation.generate": generate,
  "creation.resume": resumeSession,
  "creation.cancel": cancel,
  "creation.cleanup": cleanUp,
};

export const SESSION_REF_RESOLVERS: Readonly<Record<string, RefResolver>> = {
  creation: resolveSession,
};
