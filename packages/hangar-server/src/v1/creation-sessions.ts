/**
 * Creation sessions through the API (#515): `creation.*`. Home and `crewhaus create` call the
 * same engine functions over the same records, under the same session lease, so neither can
 * interleave with the other.
 *
 * - Reads fold the session's records and write nothing. A session the caller may not see
 *   answers the same 404 as one that does not exist.
 * - Every change is one receipted command in Home's own ledger. Discovery, and reading with a
 *   model, run as jobs that end the receipt; everything else ends with the answer.
 * - What acts on the harness a session made (building it, rehearsing it, activating it, one
 *   example more) is a command in that harness's ledger, and needs the caller's own permission
 *   on that harness beside the session. The session is held until the job behind it ended.
 * - A session that another command is changing answers 409 `session_busy` before anything is
 *   recorded, so the same request, key and all, runs once that command is done.
 * - A place on Home's computer (a folder, the demo checkout, how many folders Home looks in)
 *   reaches only a caller who manages Home's harnesses.
 * - Nothing a model or a source said is ever a setting here: generation is the engine's.
 */
import { join } from "node:path";
import { type AccessSnapshotRead, readModelConnection } from "@crewhaus/access-control";
import {
  type CommandReceipt,
  type CreationActivateRequest,
  type CreationAgreementRequest,
  type CreationAnswerRequest,
  type CreationBuildRequest,
  type CreationCleanupRequest,
  type CreationCorrectionRequest,
  type CreationGenerateRequest,
  type CreationIntentRequest,
  type CreationSourceRequest,
  type CreationStartEnd,
  type CreationStartRequest,
  type CreationStartView,
  type CreationStartWhy,
  type ErrorCode,
  isId,
  mintId,
} from "@crewhaus/control-contract";
import { type LedgerRecord, readRehearsals } from "@crewhaus/control-records";
import {
  fileAgreementApproval,
  outcomeOf,
  recordGeneratedOnHarness,
  withdrawAgreementApprovals,
} from "@crewhaus/control-service";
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
  startedOutcome,
} from "@crewhaus/creation-engine";
import {
  type AgreementDraft,
  type BeginStep,
  HARNESS_AT_WORK,
  type HarnessChecks,
  SESSION_FILES_REFUSED,
  SessionError,
  type SessionHead,
  type SessionHolder,
  type SourceAdd,
  type StepEnd,
  addToTray,
  answerQuestion,
  busyForCancel,
  cancelSession,
  cleanup,
  connectionSource,
  currentBuild,
  editAgreement,
  editIntent,
  holdMade,
  isFileError,
  keepsRunning,
  leaveOut,
  listSessions,
  madeHarness,
  madeItems,
  markActivated,
  openSession,
  pathReconcilers,
  readSession,
  readSources,
  registryReconciler,
  resume,
  runCreationJob,
  runMadeStep,
  sessionBusy,
  sessionExists,
  sessionHolder,
  startedFolder,
  uploadToTray,
} from "@crewhaus/creation-engine/session";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import {
  artifactOf,
  createProcessOps,
  installCommand,
  observeRunfile,
  readRunfile,
} from "@crewhaus/harness-supervisor";
import { BUILD_JOB_KIND, buildJobArgv } from "@crewhaus/harness-supervisor/job-kinds";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import {
  type RequestAccess,
  currentRequestAccess,
  isOwnerCaller,
  visibleToRequest,
} from "../access";
import { REGISTRY_MANAGE, REGISTRY_PATHS_NOTE, gateOnboarding } from "../onboarding";
import { placeholderIssues } from "../spec-edit";
import type { RefResolver, V1Context, V1Handler } from "./context";
import {
  activateBuild,
  activationRefusal,
  checkActivation,
  gatesAnswer,
  refuseServices,
  servedDeployment,
} from "./deployments";
import { V1Error } from "./errors";
import { addCorrection } from "./examples";
import {
  type StartedJob,
  rehearseAskOf,
  startHarnessJob,
  startRehearsal,
  submitInstall,
} from "./harness-jobs";
import { fleetSnapshot } from "./lists";
import { liveDirOf, liveDirOr409 } from "./resolve";
import {
  type Submitted,
  acceptedAnswer,
  notWritten,
  repeatedAnswer,
  replayedCommand,
  submitCommand,
} from "./submit";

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
  forbidden: { status: 403, code: "forbidden" },
  conflict: { status: 409, code: "conflict" },
  illegal: { status: 409, code: "conflict" },
  busy: { status: 409, code: "conflict" },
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
    ...(err.field !== undefined ? { details: { field: err.field } } : {}),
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

/** The harness a session made, as Home lists it, for a caller who may act on it. */
type Made = { readonly entry: HangarHarnessEntry; readonly dir: string };

type ActOptions = {
  /** The harness the command acts on: its receipt is in that harness's own history. */
  readonly on?: Made;
  /** A job ends the receipt, so this leaves it open. */
  readonly open?: boolean;
  /** Why the command holding the session stops this one; `undefined` when it does not. */
  readonly busy?: (holder: SessionHolder) => SessionError | undefined;
  /** Submits the command with the session held already: what this refuses leaves no receipt. */
  readonly hold?: (submit: () => Promise<Submitted<Ended>>) => Promise<Submitted<Ended>>;
};

/** What a session could not be held for, in the words every head answers. */
async function whileHeld<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof SessionError) throw sessionRefusal(err);
    if (!isFileError(err)) throw err;
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "not_written",
      message: SESSION_FILES_REFUSED,
    });
  }
}

/** A repeat of a command: what it answered, or the refusal it was given the first time. */
function repeated(ctx: V1Context, crs: string | undefined, replay: Submitted<unknown>) {
  return repeatedAnswer(replay, replayExtra(ctx, crs ?? startedIn(replay.receipt)));
}

/** What a caller is told when a session is there and what it holds cannot be read. */
const sessionUnreadable = () =>
  new V1Error({
    status: 503,
    code: "unavailable",
    reason: "session_unreadable",
    message:
      "The files of this setup could not be read. Check the disk and the folder's permissions, then try again.",
  });

/**
 * A handler whose session cannot be read answers in the engine's own words, wherever it was
 * read: in an answer, before a command starts, or for a repeat of one.
 */
const inWords =
  (handler: V1Handler): V1Handler =>
  async (ctx) => {
    try {
      return await handler(ctx);
    } catch (err) {
      if (err instanceof SessionError) throw sessionRefusal(err);
      throw isFileError(err) ? sessionUnreadable() : err;
    }
  };

/**
 * Run one change as a receipted command: a refusal of the engine ends the receipt rejected
 * and is answered in its own words, with the receipt beside it. A session found busy before
 * the command starts is refused with no receipt, and says when to try again: the same request
 * may be sent as it was. One that became busy after has a receipt, so it is sent as new.
 */
async function act(
  ctx: V1Context,
  crs: string | undefined,
  run: (receipt: CommandReceipt) => Extra | Promise<Extra>,
  { on, open = false, busy = sessionBusy, hold }: ActOptions = {},
) {
  const command =
    on !== undefined
      ? { target: `home/harness/${on.entry.id}`, ledger: { harness: on.dir } }
      : { ...(crs !== undefined ? { target: refOf(crs) } : {}), ledger: "workspace" as const };
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) return repeated(ctx, crs, replay);
  const holder = crs !== undefined ? sessionHolder(rootOf(ctx), crs) : undefined;
  const held = holder !== undefined ? busy(holder) : undefined;
  if (held !== undefined) throw sessionRefusal(held);
  const submit = () =>
    submitCommand<Ended>(ctx, {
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
          if (refused === undefined) {
            if (!isFileError(err)) throw err;
            return {
              settle: { state: "failed" as const, outcome: outcomeOf("unavailable") },
              value: { refused: notWritten(SESSION_FILES_REFUSED, receipt) },
            };
          }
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
  const submitted = await (hold === undefined ? submit() : whileHeld(hold(submit)));
  // The same key, sent twice at once: the other one is the command.
  if (submitted.replayed) return repeated(ctx, crs, submitted);
  const value = submitted.value;
  if (value !== undefined && "refused" in value) {
    const { retryAfterMs: _asItWas, ...input } = value.refused.input;
    throw new V1Error({
      ...input,
      details: { ...(input.details ?? {}), receipt: submitted.receipt },
    });
  }
  return acceptedAnswer(
    submitted,
    {
      ...(crs !== undefined ? { session: crs } : {}),
      ...(value?.extra ?? (crs !== undefined ? replayExtra(ctx, crs) : {})),
    },
    on?.dir,
  );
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
  const offer = await places?.templates?.().catch(() => undefined);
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
      registry: offer?.templates ?? [],
      registryReason: offer?.reason ?? null,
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
  const { sandboxFor } = ctx.deps;
  const session = sessionView(rootOf(ctx), crs, viewer, {
    model: modelOf(ctx),
    hidden: HIDDEN,
    ...(sandboxFor !== undefined ? { sandboxFor } : {}),
  });
  const { built } = session;
  const entry = session.harness === null ? undefined : ctx.deps.registry.get(session.harness);
  if (built === null || built.start === null || entry === undefined) {
    return { status: 200, body: { session } };
  }
  // The session keeps closed words of a start; here they are said, with what puts it right.
  const start = startSaid(ctx, entry, built.start as CreationStartEnd);
  return { status: 200, body: { session: { ...session, built: { ...built, start } } } };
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
      outcome: startedOutcome(body.outcome, body.template),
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

/** The connection a source names, as the tray keeps it: one Home still holds and a setup can use. */
function connectedRepository(ctx: V1Context, con: string, name: string | undefined): SourceAdd {
  try {
    return connectionSource(ctx.deps.hangarRoot, con, name);
  } catch (err) {
    if (!(err instanceof SessionError) || err.code !== "not_found") throw err;
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "connection_unknown",
      message: err.message,
      verb: "crewhaus repo list",
    });
  }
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
      ? connectedRepository(ctx, body.connection, body.name)
      : body.path !== undefined
        ? { kind: "path", path: body.path }
        : { kind: "url", url: body.url as string };
  return act(ctx, crs, (receipt) => ({
    source: addToTray(rootOf(ctx), crs, add, { cmd: receipt.id }).id,
  }));
};

const excludeSource: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  return act(ctx, crs, (receipt) => ({
    source: leaveOut(rootOf(ctx), crs, ctx.params["csrc"] ?? "", { cmd: receipt.id }).id,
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
    { open: true },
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
  return act(ctx, crs, (receipt) => ({
    rev: editIntent(rootOf(ctx), crs, edits, { expectedRev, cmd: receipt.id }).rev,
  }));
};

const answer: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const body = ctx.body as CreationAnswerRequest;
  const given = [body.answer, body.choice, body.text, body.unknown];
  if (given.filter((v) => v !== undefined).length !== 1) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "Give one of answer, choice, text or unknown.",
    });
  }
  return act(ctx, crs, (receipt) => ({
    rev: answerQuestion(rootOf(ctx), crs, ctx.params["q"] ?? "", body, { cmd: receipt.id }).rev,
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

/**
 * The folder a new harness goes in: the one asked for, or one named for it in Home's folder. A
 * session that already started in one keeps it, so it names none.
 */
function folderFor(ctx: V1Context, head: SessionHead, owner: boolean): string | undefined {
  const asked = (ctx.body as CreationGenerateRequest).dir;
  if (asked !== undefined) return asked;
  if (startedFolder(rootOf(ctx), head.crs) !== undefined) return undefined;
  const parent = ctx.deps.creationPlaces?.harnessParent;
  const planned = plannedGeneration(rootOf(ctx), head, owner);
  return parent === undefined || !("plan" in planned)
    ? undefined
    : harnessFolderFor(parent, plannedName(planned.plan));
}

const generate: V1Handler = async (ctx) => {
  const { crs, head, viewer } = sessionOf(ctx);
  const dir = folderFor(ctx, head, viewer.owner);
  return act(ctx, crs, async (receipt) => {
    const made = await generateHarness(rootOf(ctx), crs, {
      ...(dir !== undefined ? { dir } : {}),
      owner: viewer.owner,
      seesFolders: viewer.managesRegistry,
      registry: ctx.deps.registry,
      check: (yaml) => placeholderIssues(undefined, yaml),
      fileApproval: ({ harnessDir, bindingDigest, applied, ...subject }) =>
        fileAgreementApproval(harnessDir, {
          subject,
          applied,
          bindingDigest,
          proposedBy: receipt.actor,
          now: ctx.deps.now(),
        }),
      withdrawApproval: ({ crs, harnessDir }) =>
        withdrawAgreementApprovals(harnessDir, { crs, now: ctx.deps.now() }),
      cmd: receipt.id,
    });
    if (!made.ok) {
      const [first] = made.issues;
      const inTheWay = made.field === "dir" ? "folder_unusable" : "spec_exists";
      throw new V1Error({
        status: made.code === "exists" ? 409 : 422,
        code: made.code === "exists" ? "conflict" : "invalid",
        reason: made.code === "exists" ? inTheWay : made.code,
        message: first?.message ?? "These answers do not make a valid harness yet.",
        details: {
          issues: made.issues,
          ...(made.field !== undefined ? { field: made.field } : {}),
        },
      });
    }
    await recordGeneratedOnHarness(
      ctx.deps.control.commands,
      {
        crs,
        harness: made.harness,
        receipt,
        via: ctx.via,
        ...(ctx.actor !== undefined ? { actor: ctx.actor } : {}),
      },
      (reason) => ctx.deps.onWarn(`hangar-server: ${reason}`),
    );
    return {
      harness: made.harness.id,
      ...(made.decision !== undefined ? { decision: made.decision } : {}),
    };
  });
};

// ---------------------------------------------------------------------------
// The harness it made: build, rehearse, activate
// ---------------------------------------------------------------------------

/**
 * The harness this session made, on Home's list and in its folder, for a caller who holds
 * `permission` on it: owning a setup is not enough to act on a harness.
 */
function harnessMade(ctx: V1Context, crs: string, permission: string): Made {
  const { id, dir: at } = madeHarness(rootOf(ctx), crs);
  const entry = ctx.deps.registry.get(id ?? at);
  if (entry === undefined || !visibleToRequest(entry.id)) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "harness_unlisted",
      message: "This setup's harness is not on Home's list any more.",
      verb: "crewhaus harness list",
    });
  }
  if (!ctx.access.authorize(permission, { harness: entry.id }).allow) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "permission",
      needs: permission,
      message: "You need more access to this harness to do that.",
    });
  }
  return { entry, dir: liveDirOr409(entry) };
}

/** The build an activation would take, or the way to make one. */
function buildOf(crs: string, { dir }: Made): LedgerRecord {
  const build = currentBuild(dir);
  if (build === undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "nothing_built",
      message: "Nothing is built yet. Build it first.",
      verb: `crewhaus create build ${crs}`,
    });
  }
  return build;
}

/**
 * Each session's step on its harness now, by session: the job at work, its whole end, and for an
 * activation the moment the build runs, after which there is no setup left to cancel.
 */
type Going = {
  readonly jobId?: string;
  readonly activated?: Promise<void>;
  readonly over: Promise<void>;
};
const going = new Map<string, Going>();

/** Remember a step until it ended, so a cancel can stop it and wait. */
function track(
  ctx: V1Context,
  crs: string,
  step: Promise<unknown>,
  more: { readonly job?: StartedJob; readonly activated?: Promise<void> } = {},
): void {
  const { job, activated } = more;
  const key = `${rootOf(ctx)}:${crs}`;
  const over = step.then(
    () => undefined,
    (err: unknown) => {
      if (err instanceof V1Error || err instanceof SessionError) return;
      ctx.deps.onWarn(`hangar-server: a setup's step did not end: ${(err as Error).message}`);
    },
  );
  const now: Going = {
    ...(job !== undefined ? { jobId: job.jobId } : {}),
    ...(activated !== undefined ? { activated } : {}),
    over,
  };
  going.set(key, now);
  void over.then(() => {
    if (going.get(key) === now) going.delete(key);
  });
}

/**
 * Stop the build or the rehearsal this Home runs on a session's harness, and wait until the
 * session is let go. An activation is waited for only until its build runs: what comes after it
 * is the harness's, and a cancel does not stop it.
 */
async function stopGoing(ctx: V1Context, crs: string): Promise<void> {
  const now = going.get(`${rootOf(ctx)}:${crs}`);
  if (now === undefined) return;
  if (now.jobId !== undefined) ctx.deps.cancelJob?.(now.jobId);
  await Promise.race([now.over, ...(now.activated !== undefined ? [now.activated] : [])]);
}

/** Run one step as a job: the session is held until the job ended, and then says how it went. */
function madeByJob(
  ctx: V1Context,
  crs: string,
  made: Made,
  step: "build" | "rehearse",
  start: (receipt: CommandReceipt) => StartedJob,
) {
  return act(
    ctx,
    crs,
    (receipt) => {
      let job: StartedJob | undefined;
      const stepEnds = runMadeStep(
        rootOf(ctx),
        crs,
        step,
        { cmd: receipt.id, homeJob: true, now: () => new Date(ctx.deps.now()) },
        () => {
          job = start(receipt);
          return job.ended.then(() => undefined);
        },
      );
      track(ctx, crs, stepEnds, job !== undefined ? { job } : {});
      return { harness: made.entry.id, ...(job !== undefined ? { job: job.jobId } : {}) };
    },
    { on: made, open: true },
  );
}

const build: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const made = harnessMade(ctx, crs, "h.deploy");
  const { check } = ctx.body as CreationBuildRequest;
  const job = {
    kind: BUILD_JOB_KIND,
    argv: buildJobArgv({ check: check === true }),
    needs: ["h.deploy"],
  };
  return madeByJob(ctx, crs, made, "build", (receipt) =>
    startHarnessJob(ctx, made.entry, job, receipt),
  );
};

const rehearse: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const made = harnessMade(ctx, crs, "h.eval.run");
  const ask = rehearseAskOf(ctx, made.dir);
  const deployment = String(buildOf(crs, made)["id"]);
  return madeByJob(ctx, crs, made, "rehearse", (receipt) =>
    startRehearsal(ctx, made.entry, made.dir, deployment, ask, receipt),
  );
};

const gates: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const made = harnessMade(ctx, crs, "h.read");
  const { entry, dir } = made;
  const body = await gatesAnswer(ctx, entry, dir, String(buildOf(crs, made)["id"]));
  return { status: 200, body, scrubDir: dir };
};

const START_SAYS: Readonly<Record<CreationStartWhy, string>> = {
  "not-made": "It is activated, and could not be started",
  "runs-this": "It already runs this build.",
  "runs-another": "It still runs another build. Restart it to run this one.",
  "runs-unknown":
    "It runs already, and which build it runs is not known. Restart it to be sure it runs this one.",
};

/** How a start ended, in words, with the command that puts right what stopped it. */
function startSaid(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  end: CreationStartEnd,
): CreationStartView {
  const { why, cmd } = end;
  if (end.state === "starting" || why === undefined) return end;
  if (why === "runs-this") return { ...end, message: START_SAYS[why] };
  if (why !== "not-made") {
    return { ...end, message: START_SAYS[why], verb: `crewhaus daemon restart ${entry.id}` };
  }
  const dir = liveDirOf(entry);
  const receipt =
    cmd === undefined || dir === undefined
      ? undefined
      : ctx.deps.control.commands.get({ harness: dir }, cmd);
  const because = receipt?.outcome?.message;
  return {
    ...end,
    message: `${START_SAYS[why]}${because === undefined ? "" : ` (${because})`}.`,
    verb: `crewhaus daemon start ${entry.id}`,
  };
}

/** Which build a harness that is up runs, beside the active one: by what its start recorded. */
function runsWhich(dir: string): CreationStartWhy {
  const active = currentBuild(dir);
  const runs = readRunfile(dir)?.artifactDigest;
  const wanted = active === undefined ? undefined : artifactOf(active)?.digest;
  if (runs === undefined || wanted === undefined) return "runs-unknown";
  return runs === wanted ? "runs-this" : "runs-another";
}

/** Ask Home's supervisor to start the harness, as a command of its own. Never throws. */
async function startNow(ctx: V1Context, { entry, dir }: Made): Promise<CreationStartEnd> {
  // The activation's key is its own: this is another command.
  const { idempotency: _its, ...own } = ctx;
  try {
    const state = await ctx.deps.observedDaemonState(entry);
    if (state === "running" || state === "starting") {
      return { state: "not-started", why: runsWhich(dir) };
    }
    const { receipt } = await submitCommand(
      { ...own, body: {} },
      {
        kind: "controls.start",
        target: `home/harness/${entry.id}`,
        ledger: { harness: dir },
      },
    );
    return receipt.state === "rejected" || receipt.state === "failed"
      ? { state: "not-started", cmd: receipt.id, why: "not-made" }
      : { state: "starting", cmd: receipt.id };
  } catch (err) {
    ctx.deps.onWarn(`hangar-server: a start was not made: ${(err as Error).message}`);
    return { state: "not-started", why: "not-made" };
  }
}

type Activated = { readonly extra: Extra } | { readonly refused: V1Error };

/** Another build is there than the one a person was shown: refused, with that one's checks. */
async function buildChanged(ctx: V1Context, { entry, dir }: Made, dep: string): Promise<V1Error> {
  const { owner, gates } = await gatesAnswer(ctx, entry, dir, dep);
  return new V1Error({
    status: 409,
    code: "conflict",
    reason: "build_changed",
    message: "A newer build is there now. Look at its checks, then activate it.",
    details: { deployment: dep, owner, gates },
  });
}

/** What a person may be told to run where the harness is: with its folder, to who may see it. */
const inFolder = (viewer: SessionViewer, dir: string, command: string): string =>
  viewer.managesRegistry ? `cd ${shellWord(dir)} && ${command}` : command;

/**
 * Activate the build the person was shown: with the session held, and before anything is
 * written, it has to be the one an activation would take now. Then start the harness when that
 * was asked for and it keeps running. The
 * packages of a build that never ran here are installed first, by a job; the answer comes
 * before that, and the session says how it ended. Nothing after the activation undoes it.
 */
const activate: V1Handler = async (ctx) => {
  const { crs, viewer } = sessionOf(ctx);
  refuseServices(ctx, "Activating a build");
  const made = harnessMade(ctx, crs, "h.deploy");
  const { entry, dir } = made;
  const body = ctx.body as CreationActivateRequest;
  const { deployment: shown, host, start: asksToStart, acknowledge } = body;
  if (asksToStart) harnessMade(ctx, crs, "h.control");
  const ask = { host, ...(acknowledge !== undefined ? { acknowledge } : {}) };
  checkActivation(ctx, dir, ask);
  buildOf(crs, made);
  const move = { now: () => new Date(ctx.deps.now()) };
  const activated = Promise.withResolvers<void>();
  let confirmed: { readonly build: LedgerRecord; readonly begin: BeginStep } | undefined;
  const hold = async (submit: () => Promise<Submitted<Ended>>) => {
    const submitted = Promise.withResolvers<Submitted<Ended>>();
    const over = holdMade(
      rootOf(ctx),
      crs,
      "activate",
      { homeJob: true, ...move },
      async (begin) => {
        const build = buildOf(crs, made);
        if (build["id"] !== shown) throw await buildChanged(ctx, made, String(build["id"]));
        confirmed = { build, begin };
        submitted.resolve(await submit());
      },
    );
    track(ctx, crs, over, { activated: activated.promise });
    over.catch(submitted.reject);
    return submitted.promise;
  };
  return act(
    ctx,
    crs,
    async (receipt) => {
      if (confirmed === undefined) throw new Error("an activation was not held");
      const { build, begin } = confirmed;
      const answered = Promise.withResolvers<Activated>();
      const stepEnds = begin(receipt.id, async (): Promise<StepEnd> => {
        let record = build;
        // One that runs already, activated somewhere else, is what this setup came to.
        if (record["state"] !== "active") {
          const answer = await activateBuild(ctx, entry, dir, String(record["id"]), ask, receipt);
          if (!answer.ok) {
            answered.resolve({ refused: activationRefusal(answer, entry) });
            return { state: "pending" };
          }
          record = answer.record;
        }
        markActivated(rootOf(ctx), crs, { cmd: receipt.id, ...move });
        activated.resolve();
        const deployment = servedDeployment(record, entry);
        const done = (start?: CreationStartView) =>
          answered.resolve({
            extra: { harness: entry.id, deployment, ...(start !== undefined ? { start } : {}) },
          });
        const artifact = artifactOf(record);
        const { shape } = (record["artifact"] ?? {}) as { readonly shape?: string };
        if (artifact === undefined || shape === undefined || !keepsRunning(shape)) {
          done();
          return { state: "succeeded" };
        }
        const install = installCommand(dir, artifact);
        if (!asksToStart) {
          done({
            state: "not-started",
            message:
              install === undefined
                ? "It stays stopped until you start it."
                : "Its packages have to be installed before it starts.",
            verb:
              install === undefined
                ? `crewhaus daemon start ${entry.id}`
                : inFolder(viewer, dir, install),
          });
          return { state: "succeeded" };
        }
        if (install === undefined) {
          const start = await startNow(ctx, made);
          done(startSaid(ctx, entry, start));
          return { state: "succeeded", start };
        }
        let queued: Awaited<ReturnType<typeof submitInstall>>;
        try {
          queued = await submitInstall(ctx, entry, dir);
        } catch {
          done({
            state: "not-started",
            message: "Its packages have to be installed before it starts.",
            verb: inFolder(viewer, dir, install),
          });
          return { state: "needs-user-action", remedy: "install-runtime-packages" };
        }
        done({ state: "installing", cmd: queued.cmd });
        const ended = await queued.job.ended;
        if (ended?.state !== "done") {
          return { state: "needs-user-action", remedy: "install-runtime-packages" };
        }
        // The answer was given before this: the session keeps how the start went.
        return { state: "succeeded", start: await startNow(ctx, made) };
      });
      // An error before the answer is the answer; one after it is Home's own to say.
      stepEnds.catch(answered.reject);
      const answer = await answered.promise;
      if ("refused" in answer) throw answer.refused;
      return answer.extra;
    },
    { on: made, hold },
  );
};

const correct: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  const made = harnessMade(ctx, crs, "h.data.write");
  const { rh, expected } = ctx.body as CreationCorrectionRequest;
  const read = readRehearsals(made.dir);
  const row = read.state === "present" ? read.rows.find((r) => r.id === rh) : undefined;
  if (row === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "rehearsal_unknown",
      message: "This setup has no rehearsal by that id.",
    });
  }
  return act(
    ctx,
    crs,
    async (receipt) => ({ case: await addCorrection(made.dir, row, expected, receipt.id) }),
    { on: made },
  );
};

const resumeSession: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  return act(ctx, crs, async (receipt) => {
    const looks = [...pathReconcilers(), registryReconciler(ctx.deps.registry)];
    const plan = await resume(rootOf(ctx), crs, looks, { cmd: receipt.id });
    return { retry: plan.retry };
  });
};

/**
 * Cancelling stops the session's own jobs first, and waits for them to end. What Home did not
 * start, a command in a terminal, is never stopped from here. A setup whose build was activated
 * has nothing left to cancel, and is told so at once.
 */
const cancel: V1Handler = async (ctx) => {
  const { crs } = sessionOf(ctx);
  return act(
    ctx,
    crs,
    async (receipt) => {
      await ctx.deps.cancelWorkspaceJobs?.(crs);
      await stopGoing(ctx, crs);
      cancelSession(rootOf(ctx), crs, { cmd: receipt.id });
      return {};
    },
    { busy: (holder) => (holder.homeJob === true ? undefined : busyForCancel(holder)) },
  );
};

/**
 * What a cleanup asks before it removes a harness: removing one here is its owner's, as it is
 * from the harness's own page, and never while it runs or has GitHub access on record.
 */
function harnessChecks(ctx: V1Context, viewer: SessionViewer): HarnessChecks {
  const entryOf = (dir: string) => ctx.deps.registry.get(dir);
  return {
    registered: (dir) => entryOf(dir) !== undefined,
    mayRemove: ({ dir, id }) => {
      const harness = entryOf(dir)?.id ?? id;
      return harness === null
        ? viewer.owner
        : ctx.access.authorize("h.registry.admin", { harness }).allow;
    },
    running: async (dir) => {
      const entry = entryOf(dir);
      if (entry === undefined) return observeRunfile(dir, createProcessOps()).state === "live";
      const state = await ctx.deps.observedDaemonState(entry);
      return state === "running" || state === "starting" || state === "draining";
    },
    held: (dir) =>
      ctx.deps.registry.heldBy(dir, { forAnyone: true }) ??
      (ctx.deps.harnessAtWork?.(entryOf(dir)?.dir ?? dir) === true ? HARNESS_AT_WORK : undefined),
  };
}

const cleanUp: V1Handler = async (ctx) => {
  const { crs, viewer } = sessionOf(ctx);
  const { dryRun = true, resources, confirmName } = ctx.body as CreationCleanupRequest;
  const plan = madeItems(rootOf(ctx), crs).filter(
    (item) => resources === undefined || resources.includes(resourceId(item)),
  );
  return act(ctx, crs, async (receipt) => {
    const done = await cleanup(rootOf(ctx), crs, plan, {
      cmd: receipt.id,
      confirm: !dryRun,
      ...(confirmName !== undefined ? { confirmName } : {}),
      harness: harnessChecks(ctx, viewer),
      unregister: (named) => {
        const entry = ctx.deps.registry.get(named);
        if (entry !== undefined) ctx.deps.registry.remove(entry.id);
      },
    });
    return {
      dryRun: done.dryRun,
      ...(done.blocked === true ? { blocked: true } : {}),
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

const HANDLERS: Readonly<Record<string, V1Handler>> = {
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
  "creation.build": build,
  "creation.rehearse": rehearse,
  "creation.gates": gates,
  "creation.activate": activate,
  "creation.corrections.add": correct,
  "creation.resume": resumeSession,
  "creation.cancel": cancel,
  "creation.cleanup": cleanUp,
};

export const SESSION_HANDLERS: Readonly<Record<string, V1Handler>> = Object.fromEntries(
  Object.entries(HANDLERS).map(([op, handler]) => [op, inWords(handler)]),
);

export const SESSION_REF_RESOLVERS: Readonly<Record<string, RefResolver>> = {
  creation: resolveSession,
};
