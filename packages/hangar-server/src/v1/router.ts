/**
 * The versioned API, `crewhaus.hangar.v1`, at `/api/v1`, behind Home's one choke point.
 * A request reaches this router only after authentication and `authorizeRequest` decided
 * its operation row; here it is checked again for shape and answered:
 *
 * 1. `CrewHaus-Protocol`, when sent, names this protocol (any other is 400
 *    `unsupported_protocol`), and every answer echoes it.
 * 2. An operation declared and not served yet answers 501 `unsupported` with its twin.
 * 3. The query holds only the names the operation takes, and the body parses strictly
 *    with the operation's request schema: an unknown field is 400 `invalid` naming it. An
 *    operation that declares `rawBody` takes a file instead, read within its own cap.
 * 4. The handler answers; every answer passes the dispatch masker at this one exit (made
 *    ready for it by `readyForMask`, then `maskDeep`), with the harness's scrubber or the
 *    fleet's.
 *
 * A part of Home that reads for a member asks through `invoke`: the same rows, the same
 * handlers and the same masker, in process, for reads only. It is decided on the access
 * records as they stand at that read, and nothing about a person is ever in its answer.
 *
 * What a member confirmed for Home's assistant to carry out runs through `carryOut`: the
 * same rows, checks and handlers, as that member, for the few operations a rule can name
 * (`ASSISTANT_ELIGIBLE`). Only the handler of `assistant.act` is handed it.
 */
import { createHash } from "node:crypto";
import {
  type CommandReceipt,
  FILE_NAME_HEADER,
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_VALUE_RE,
  type OperationRow,
  PROTOCOL_HEADER,
  PROTOCOL_ID,
  isId,
  parseRef,
} from "@crewhaus/control-contract";
import { EXECUTION_RUN_ID_RE } from "@crewhaus/control-contract";
import { assistantEligible } from "@crewhaus/control-contract/delegation";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import type { LedgerChoice } from "@crewhaus/control-service";
import {
  readRequestBodyCapped,
  readRequestBytesCapped,
} from "@crewhaus/gateway-protocol/body-limit";
import {
  type Caller,
  type RequestAccess,
  authorizeRequest,
  currentRequestAccess,
  requestAccessFor,
  withRequestAccess,
  withholdPeople,
  withoutPeople,
} from "../access";
import { HttpError, json } from "../http";
import { maskDeep, readyForMask } from "../mask";
import type { RequestMatch } from "../route-match";
import { isReadOnlyRefused } from "../settings";
import {
  HOME_AREAS,
  type HomeAreaRuntime,
  V1_NOT_SERVED,
  capabilityProvidersOf,
  handlersOf,
  homeCompositionProblems,
  projectionsOf,
  refResolversOf,
  streamSourcesOf,
} from "./areas";
import type {
  CarriedOut,
  CarryOut,
  DaemonState,
  InvokeAnswer,
  InvokeRead,
  V1Context,
  V1Deps,
  V1Handler,
} from "./context";
import { V1Error, protocolHeaders, v1ErrorBody, v1ErrorHeaders } from "./errors";
import { bodyFor } from "./host-name";
import { OPERATION_BY_ID, matchOperation } from "./match";
import { commandLedgerOf, entryOf } from "./resolve";
import { findExecution, findRun, startedRunIn } from "./runs";
import { type StreamPlan, v1EventStream } from "./stream";
import { twinVerb } from "./twin-verb";

export { twinVerb };

/** A body the API takes is a few kilobytes; anything past this is not one. */
const MAX_BODY_BYTES = 256 * 1024;

/** A file's own name: no folder in it, and no control character. */
const plainFileName = (name: string): boolean =>
  ![...name].some((c) => c === "/" || c === "\\" || c < " " || c === "\u007f");

/** The query names each request schema takes; an operation with a `{ref}`, `{cmd}` or `{run}` also takes `harness`. */
const QUERY_NAMES: Readonly<Record<string, readonly string[]>> = {
  listQuery: ["limit", "cursor"],
  decisionListQuery: ["limit", "cursor", "harness", "state"],
  streamQuery: ["after"],
  runStreamQuery: ["after", "view"],
  noBody: [],
  attentionListQuery: ["harness", "kind", "band", "state", "limit", "cursor"],
  attentionMetricsQuery: ["harness", "since"],
  exportFormatQuery: ["format"],
  githubStatusQuery: ["flow"],
  inspectTimelineQuery: ["view", "limit", "before", "after"],
  inspectRawQuery: ["before"],
  knowledgeItemsQuery: ["type", "status", "scope", "backend", "tag", "limit", "cursor"],
};

export type V1Router = {
  handle(req: Request, url: URL, segs: readonly string[]): Promise<Response>;
  /**
   * What the choke point decides a v1 row on, worked out first: the harness its `{h}`,
   * `{ref}` or `{cmd}` names (`null` for none this Home has), and whether it asks about
   * the caller's own token, device or link.
   */
  targetOf(
    matched: RequestMatch,
    url: URL,
    caller: Caller,
  ): {
    readonly targetHarness?: string | null;
    readonly selfScope?: true;
    /**
     * On a row qualified `creating-service`: who started the run it names (or, for a list,
     * the caller). The credential in `runByCredential` decides.
     */
    readonly runBy?: string;
    /** On a row qualified `creating-service`: the credential that started the run it names (or, for a list, the caller's). */
    readonly runByCredential?: string;
  };
  /** `GET /api/v1` for a caller who sent no credential: the protocol and how to sign in. */
  discoverAnonymous(): Response;
  /**
   * One read, in process, for a caller Home already knows: what the same request would be
   * answered, masked, with everything about people withheld, whoever asks. Only a read is
   * served ({@link notARead}); it is authorized on a fresh view of the access records, so a
   * grant that ended since the caller's request began is not used again. Never throws.
   *
   * First consumer: Home's assistant.
   */
  invoke(input: InvokeRead & { readonly caller: Caller }): Promise<InvokeAnswer>;
  /**
   * One operation a member confirmed, run as that member: matched, authorized on a fresh
   * view of the access records, refused while Home is read-only, its body checked, and
   * answered by its ordinary handler, whose receipt names the member as its actor and the rule as its authority. Any
   * operation no rule can name, any other authority and any other harness is refused before
   * a handler runs. It answers the status and the receipt that was written, as it stands
   * then, also for one that was refused or failed; never the rest. Never throws.
   *
   * First consumer: `assistant.act`.
   */
  carryOut(
    input: CarryOut & { readonly caller: Caller; readonly origin?: string },
  ): Promise<CarriedOut>;
};

/** The operations that read although they are a POST: a query never stands in an address. */
export const INVOKABLE_POSTS: ReadonlySet<string> = new Set(["search.query"]);

/** The one row any signed-in caller may ask that {@link V1Router.invoke} serves. */
const INVOKABLE_UNSCOPED: ReadonlySet<string> = new Set(["refs.resolve"]);

/**
 * Why `invoke` never serves an operation, or `undefined` for one that only reads records.
 * That a row writes no receipt is not enough: minting a scoped token and the sign-in rows
 * write none either.
 */
export function notARead(op: OperationRow): string | undefined {
  if (op.receipt !== "none") return "writes_receipt";
  if (op.stream !== undefined) return "streams";
  if (op.rawBody !== undefined) return "takes_file";
  if (op.secretFields !== undefined) return "takes_secret";
  if (
    (op.permission === "public" || op.permission === "authenticated") &&
    !INVOKABLE_UNSCOPED.has(op.id)
  ) {
    return "no_permission_of_its_own";
  }
  if (op.method !== "GET" && !INVOKABLE_POSTS.has(op.id)) return "not_a_read";
  return undefined;
}

/**
 * The decoded path segments an operation's template makes with these params, or
 * `undefined` when a param is missing, left over, or no value its place takes. A `{ref}`
 * is its three segments; no other param holds a `/`. The segments have to match the same
 * row again with the same params, so what is asked is the row that is named.
 *
 * First consumers: {@link V1Router.invoke}, and the harness an operation would act on.
 */
export function matchOf(
  op: OperationRow,
  params: Readonly<Record<string, string>>,
): { readonly matched: RequestMatch; readonly segments: readonly string[] } | undefined {
  const used = new Set<string>();
  const segments: string[] = [];
  for (const part of op.path.split("/").filter((piece) => piece !== "")) {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    if (name === undefined) {
      segments.push(part);
      continue;
    }
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    if (typeof value !== "string" || value === "") return undefined;
    if (name !== "ref" && value.includes("/")) return undefined;
    used.add(name);
    segments.push(...value.split("/"));
  }
  if (Object.keys(params).some((name) => !used.has(name))) return undefined;
  const matched = matchOperation(op.method, segments);
  if (matched === undefined || matched.row.key !== op.id) return undefined;
  const same =
    Object.keys(matched.params).length === used.size &&
    [...used].every((name) => matched.params[name] === params[name]);
  return same ? { matched, segments } : undefined;
}

/** The supervisor's state in the API's words. */
export function daemonStateOf(state: string): DaemonState {
  switch (state) {
    case "running":
      return "running";
    case "preflight":
    case "starting":
      return "starting";
    case "draining":
      return "draining";
    case "crashed":
    case "crash-looping":
      return "crashed";
    case "stopped":
    case "parked":
    case "terminal":
      return "stopped";
    default:
      return "unknown";
  }
}

function unknownFieldsOf(error: unknown): string[] {
  const issues = (error as { issues?: readonly { code?: string; keys?: readonly string[] }[] })
    .issues;
  return (issues ?? []).flatMap((issue) =>
    issue.code === "unrecognized_keys" ? [...(issue.keys ?? [])] : [],
  );
}

function viaOf(caller: Caller): V1Context["via"] {
  return caller.via === "service" || caller.via === "personal" || caller.via === "scoped"
    ? "sdk"
    : "home";
}

/**
 * Build the router once, beside the receipts middleware. A composition with a problem is
 * refused at boot, with the reason.
 */
export function createV1Router(
  deps: V1Deps,
  areas: readonly HomeAreaRuntime[] = HOME_AREAS,
): V1Router {
  const problems = homeCompositionProblems(areas);
  if (problems.length > 0) {
    throw new Error(
      `hangar-server: the API's area composition is refused:\n  ${problems.join("\n  ")}`,
    );
  }
  const handlers = handlersOf(areas);
  const refResolvers = refResolversOf(areas);
  const capabilityProviders = capabilityProvidersOf(areas);
  const projections = projectionsOf(areas);
  const streamSources = streamSourcesOf(areas);

  const exit = (status: number, body: unknown, scrubDir?: string, headers = {}): Response => {
    const scrub = scrubDir === undefined ? deps.fleetScrub() : deps.harnessScrub(scrubDir);
    const shown = bodyFor(body, currentRequestAccess());
    return json(maskDeep(readyForMask(shown, scrub), scrub), status, {
      ...protocolHeaders(),
      "cache-control": "no-store",
      ...headers,
    });
  };

  /**
   * A stream's answer: the one writer, with the scrubber `exit` would choose, the protocol
   * headers, and the caller's authority as it stands at each batch.
   */
  const streamExit = (
    plan: StreamPlan,
    scrubDir: string | undefined,
    access: RequestAccess,
  ): Response =>
    v1EventStream({
      ...plan,
      ...(deps.streamTimings ?? {}),
      scrub: scrubDir === undefined ? deps.fleetScrub() : deps.harnessScrub(scrubDir),
      // A Home that lends no fresh view (a test's) keeps the request's own.
      accessNow: () => deps.accessNow?.(access.caller) ?? access,
      headers: protocolHeaders(),
      onWarn: deps.onWarn,
    });

  const refuse = (error: V1Error): Response =>
    exit(error.input.status, v1ErrorBody(error.input), undefined, v1ErrorHeaders(error.input));

  const queryOf = (op: OperationRow, url: URL): Record<string, string> => {
    const allowed = new Set(QUERY_NAMES[op.request] ?? []);
    if (op.path.includes("{ref}") || op.path.includes("{cmd}") || op.path.includes("{run}")) {
      allowed.add("harness");
    }
    const out: Record<string, string> = {};
    const unknown: string[] = [];
    for (const [name, value] of url.searchParams.entries()) {
      if (!allowed.has(name) || Object.hasOwn(out, name)) unknown.push(name);
      else out[name] = value;
    }
    if (unknown.length > 0) {
      throw new V1Error({
        status: 400,
        code: "invalid",
        reason: "unknown_fields",
        message: `This operation does not take: ${[...new Set(unknown)].join(", ")}.`,
        details: { unknownFields: [...new Set(unknown)] },
      });
    }
    return out;
  };

  const bodyOf = async (op: OperationRow, req: Request): Promise<Record<string, unknown>> => {
    if (op.method === "GET") return {};
    const read = await readRequestBodyCapped(req, MAX_BODY_BYTES);
    if (!read.ok) {
      throw new V1Error({
        status: 400,
        code: "invalid",
        reason: "body_too_large",
        message: "The request body is too large.",
      });
    }
    let parsed: unknown;
    try {
      parsed = read.text.trim() === "" ? {} : JSON.parse(read.text);
    } catch {
      throw new V1Error({
        status: 400,
        code: "invalid",
        reason: "body_invalid",
        message: "The request body is not JSON.",
      });
    }
    return checkedBody(op, parsed);
  };

  /**
   * A request whose body is a file: read whole within the operation's cap, counted as it
   * arrives. What the request schema checks, and what an `Idempotency-Key` covers, is the
   * file's name, size and digest.
   */
  const fileOf = async (
    op: OperationRow,
    maxBytes: number,
    req: Request,
  ): Promise<{ readonly body: Record<string, unknown>; readonly raw: Uint8Array }> => {
    const read = await readRequestBytesCapped(req, maxBytes);
    if (!read.ok) {
      const tooLarge = read.response.status === 413;
      throw new V1Error({
        status: read.response.status,
        code: "invalid",
        reason: tooLarge ? "body_too_large" : "body_invalid",
        message: tooLarge
          ? `A file may be at most ${maxBytes} bytes.`
          : "The file could not be read.",
        ...(tooLarge ? { details: { maxBytes } } : {}),
      });
    }
    let name = "";
    try {
      name = decodeURIComponent(req.headers.get(FILE_NAME_HEADER) ?? "");
    } catch {
      // Not percent-encoded: refused below like a missing one.
    }
    if (name === "" || !plainFileName(name)) {
      throw new V1Error({
        status: 400,
        code: "invalid",
        reason: "file_name",
        message: `Send the file's own name, percent-encoded, in ${FILE_NAME_HEADER}.`,
      });
    }
    const body = checkedBody(op, {
      name,
      bytes: read.bytes.byteLength,
      sha256: createHash("sha256").update(read.bytes).digest("hex"),
    });
    return { body, raw: read.bytes };
  };

  /** A parsed body, checked strictly with the operation's request schema. */
  const checkedBody = (op: OperationRow, parsed: unknown): Record<string, unknown> => {
    const schema = (SCHEMAS as Readonly<Record<string, { safeParse(v: unknown): unknown }>>)[
      op.request
    ];
    const checked = schema?.safeParse(parsed) as
      | { success: true; data: unknown }
      | { success: false; error: unknown }
      | undefined;
    if (checked === undefined || !checked.success) {
      const unknownFields = checked === undefined ? [] : unknownFieldsOf(checked.error);
      throw new V1Error({
        status: 400,
        code: "invalid",
        reason: unknownFields.length > 0 ? "unknown_fields" : "body_invalid",
        message:
          unknownFields.length > 0
            ? `This operation does not take: ${unknownFields.join(", ")}.`
            : "The request body is not what this operation takes.",
        ...(unknownFields.length > 0 ? { details: { unknownFields } } : {}),
      });
    }
    const data = checked.data;
    return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  };

  const handle = async (req: Request, url: URL, segs: readonly string[]): Promise<Response> => {
    try {
      const asked = req.headers.get(PROTOCOL_HEADER);
      if (asked !== null && asked.trim() !== PROTOCOL_ID) {
        throw new V1Error({
          status: 400,
          code: "unsupported_protocol",
          reason: "protocol",
          message: `This Home speaks ${PROTOCOL_ID}.`,
          details: { supported: [PROTOCOL_ID] },
        });
      }
      const matched = matchOperation(req.method, ["api", ...segs]);
      const op = matched === undefined ? undefined : OPERATION_BY_ID.get(matched.row.key);
      if (matched === undefined || op === undefined) {
        throw new V1Error({
          status: 404,
          code: "not_found",
          reason: "no_route",
          message: "not found",
        });
      }
      const handler = handlerOf(op, matched.params);
      const access = currentRequestAccess();
      if (access === undefined) {
        throw new V1Error({
          status: 401,
          code: "unauthenticated",
          reason: "no_credential",
          message: "missing or invalid bearer token",
        });
      }
      const idempotency = req.headers.get(IDEMPOTENCY_HEADER) ?? undefined;
      if (idempotency !== undefined && !IDEMPOTENCY_VALUE_RE.test(idempotency)) {
        throw new V1Error({
          status: 400,
          code: "invalid",
          reason: "idempotency_key",
          message: `${IDEMPOTENCY_HEADER} must be 1-128 of A-Z a-z 0-9 . _ : -`,
        });
      }
      const caller = access.caller;
      // A service repeats a command only under the key it was first sent with.
      if (
        op.idempotency === "required-for-services" &&
        caller.via === "service" &&
        idempotency === undefined
      ) {
        throw new V1Error({
          status: 400,
          code: "invalid",
          reason: "idempotency_required",
          message: `A service sends ${IDEMPOTENCY_HEADER} with this operation.`,
        });
      }
      const query = queryOf(op, url);
      const file =
        op.rawBody !== undefined ? await fileOf(op, op.rawBody.maxBytes, req) : undefined;
      const body = file !== undefined ? file.body : await bodyOf(op, req);
      const answer = await handler(
        contextOf({
          req,
          url,
          op,
          params: matched.params,
          query,
          body,
          ...(file !== undefined ? { raw: file.raw } : {}),
          access,
          ...(idempotency !== undefined ? { idempotency } : {}),
        }),
      );
      if ("stream" in answer) return streamExit(answer.stream, answer.scrubDir, access);
      return exit(answer.status, answer.body, answer.scrubDir, answer.headers ?? {});
    } catch (err) {
      return refuse(errorOf(err));
    }
  };

  /** The handler that serves an operation, or 501 saying what does the same instead. */
  const handlerOf = (op: OperationRow, params: Readonly<Record<string, string>>): V1Handler => {
    const notServed = V1_NOT_SERVED[op.id];
    if (notServed !== undefined) {
      const verb = twinVerb(op, params);
      throw new V1Error({
        status: 501,
        code: "unsupported",
        reason: "not_served",
        message: notServed,
        ...(verb !== undefined ? { verb } : {}),
      });
    }
    const handler = handlers.get(op.id);
    if (handler === undefined) {
      throw new V1Error({
        status: 501,
        code: "unsupported",
        reason: "not_served",
        message: "This operation is not served by this Home.",
      });
    }
    return handler;
  };

  /** What a handler is handed, for a request and for an in-process read alike. */
  const contextOf = (
    asked: Pick<V1Context, "req" | "url" | "op" | "params" | "query" | "body" | "access"> &
      Partial<Pick<V1Context, "raw" | "idempotency" | "authority" | "receipted">>,
  ): V1Context => {
    const { caller } = asked.access;
    return {
      ...asked,
      deps,
      via: viaOf(caller),
      refResolvers,
      capabilityProviders,
      projections,
      streamSources,
      invoke: (read) => invoke({ ...read, caller, origin: asked.url.origin }),
      actsOn: (operation, params) => harnessActedOn(operation, params, asked.url, caller),
      ...(asked.op.id === "assistant.act"
        ? { carryOut: (input) => carryOut({ ...input, caller, origin: asked.url.origin }) }
        : {}),
      ...(caller.actor !== null && isId("prn", caller.principal)
        ? {
            actor: caller.principal,
            ...("credential" in caller.actor ? { credentialRef: caller.actor.credential } : {}),
            ...(caller.sessionRef !== undefined ? { sessionRef: caller.sessionRef } : {}),
          }
        : {}),
    };
  };

  /** An error as the envelope says it; one nobody expected is told to this computer only. */
  const errorOf = (err: unknown): V1Error => {
    if (err instanceof V1Error) return err;
    if (err instanceof HttpError) {
      return new V1Error({
        status: err.status,
        code: codeForStatus(err.status),
        message: err.message,
        ...(err.body !== undefined ? { details: err.body } : {}),
      });
    }
    deps.onWarn(
      `hangar-server: unhandled API error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return new V1Error({
      status: 500,
      code: "internal",
      reason: "internal",
      message: "internal error",
    });
  };

  const harnessActedOn = (
    op: OperationRow,
    params: Readonly<Record<string, string>>,
    from: URL,
    caller: Caller,
  ): string | null | undefined => {
    const found = matchOf(op, params);
    return found === undefined
      ? undefined
      : (targetOf(found.matched, new URL(from.origin), caller).targetHarness ?? null);
  };

  const invoke: V1Router["invoke"] = async (input) => {
    const refused = (
      status: number,
      code: string,
      reason: string,
      message: string,
    ): InvokeAnswer => ({ ok: false, status, code, reason, message });
    try {
      const op = OPERATION_BY_ID.get(input.operation);
      if (op === undefined) return refused(404, "not_found", "no_operation", "not found");
      const why = notARead(op);
      if (why !== undefined) {
        return refused(403, "forbidden", why, "Only an operation that reads is served here.");
      }
      const found = matchOf(op, input.params);
      if (found === undefined) {
        return refused(400, "invalid", "params", "This operation does not take those values.");
      }
      const { matched, segments } = found;
      const url = new URL(input.origin ?? "http://127.0.0.1");
      url.pathname = `/${segments.map(encodeURIComponent).join("/")}`;
      for (const [name, value] of Object.entries(input.query ?? {})) {
        url.searchParams.append(name, value);
      }
      // Nothing of the caller's own request is carried over but who they are.
      const req = new Request(url.href, {
        method: op.method,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      const view = deps.viewNow?.();
      if (view === undefined) {
        return refused(503, "unavailable", "no_view", "Home's access records cannot be read now.");
      }
      const { caller } = input;
      const access = withoutPeople(requestAccessFor(caller, view));
      return await withRequestAccess(access, async (): Promise<InvokeAnswer> => {
        const target = targetOf(matched, url, caller);
        const decided = authorizeRequest({
          row: matched.row,
          params: matched.params,
          caller,
          view,
          ...target,
        });
        if (!decided.allow) {
          const { status, code, reason, message } = decided.refusal;
          return refused(status, code, reason, message);
        }
        const { onlyHarness } = input;
        if (
          onlyHarness !== undefined &&
          target.targetHarness !== undefined &&
          target.targetHarness !== onlyHarness
        ) {
          return refused(404, "not_found", "other_harness", "Nothing by that name is there.");
        }
        if (input.signal?.aborted === true) {
          return refused(503, "unavailable", "stopped", "The read was stopped.");
        }
        const answer = await handlerOf(
          op,
          matched.params,
        )(
          contextOf({
            req,
            url,
            op,
            params: matched.params,
            query: queryOf(op, url),
            body: op.method === "GET" ? {} : checkedBody(op, input.body ?? {}),
            access,
          }),
        );
        if ("stream" in answer) return refused(403, "forbidden", "streams", "That is a stream.");
        const scrub =
          answer.scrubDir === undefined ? deps.fleetScrub() : deps.harnessScrub(answer.scrubDir);
        const shown = withholdPeople(bodyFor(answer.body, access), () => false);
        return {
          ok: true,
          status: answer.status,
          body: maskDeep(readyForMask(shown, scrub), scrub),
        };
      });
    } catch (err) {
      const { status, code, reason, message } = errorOf(err).input;
      const scrub = deps.fleetScrub();
      return refused(status, String(code), reason ?? String(code), scrub(message));
    }
  };

  const carryOut: V1Router["carryOut"] = async (input) => {
    const refused = (status: number, code: string, reason: string): CarriedOut => ({
      status,
      refused: { code, reason },
    });
    let written: { readonly receipt: CommandReceipt; readonly ledger: LedgerChoice } | undefined;
    /** The receipt it wrote as it stands now, whatever its handler answered. */
    const receiptNow = (): Pick<CarriedOut, "receipt"> => {
      if (written === undefined) return {};
      const { id, state, effects } =
        deps.control.commands.get(written.ledger, written.receipt.id) ?? written.receipt;
      return { receipt: { id, state, effects } };
    };
    try {
      const { caller, authority, onlyHarness } = input;
      const op = OPERATION_BY_ID.get(input.operation);
      if (
        op === undefined ||
        assistantEligible(op.id) === undefined ||
        authority.kind !== "assistant-rule"
      ) {
        return refused(403, "forbidden", "not_eligible");
      }
      const found = matchOf(op, input.params);
      if (found === undefined) return refused(400, "invalid", "params");
      const { matched, segments } = found;
      const url = new URL(input.origin ?? "http://127.0.0.1");
      url.pathname = `/${segments.map(encodeURIComponent).join("/")}`;
      const view = deps.viewNow?.();
      if (view === undefined) return refused(503, "unavailable", "no_view");
      const access = requestAccessFor(caller, view);
      return await withRequestAccess(access, async (): Promise<CarriedOut> => {
        const target = targetOf(matched, url, caller);
        const decided = authorizeRequest({
          row: matched.row,
          params: matched.params,
          caller,
          view,
          ...target,
        });
        if (!decided.allow) {
          const { status, code, reason } = decided.refusal;
          return refused(status, code, reason);
        }
        // An operation on something of Home's own (an inbox item) names its harness in its body.
        const named = input.body["harness"];
        const acts =
          target.targetHarness ??
          (typeof named === "string" ? entryOf(deps, named)?.id : undefined);
        if (acts !== onlyHarness) return refused(404, "not_found", "other_harness");
        // As for the request itself: what writes a receipt is not done in read-only mode.
        if (deps.readOnlyNow() && isReadOnlyRefused(matched.row)) {
          return refused(403, "read_only", "read_only");
        }
        const answer = await handlerOf(
          op,
          matched.params,
        )(
          contextOf({
            // Nothing of the caller's own request is carried over but who they are.
            req: new Request(url.href, { method: op.method }),
            url,
            op,
            params: matched.params,
            query: {},
            body: checkedBody(op, input.body),
            access,
            idempotency: input.idempotency,
            authority,
            receipted: (receipt, ledger) => {
              // Its own, where the operation wrote another beside it.
              if (written === undefined || receipt.kind === op.id) written = { receipt, ledger };
            },
          }),
        );
        if ("stream" in answer) return refused(403, "forbidden", "streams");
        return { status: answer.status, ...receiptNow() };
      });
    } catch (err) {
      const { status, code, reason } = errorOf(err).input;
      return { ...refused(status, String(code), reason ?? String(code)), ...receiptNow() };
    }
  };

  const targetOf: V1Router["targetOf"] = (matched, url, caller) => {
    const op = OPERATION_BY_ID.get(matched.row.key);
    if (op === undefined) return {};
    const out: {
      targetHarness?: string | null;
      selfScope?: true;
      runBy?: string;
      runByCredential?: string;
    } = {};
    const { h, ref, cmd, run } = matched.params;
    const creating = op.qualifiers.includes("creating-service");
    const credential =
      caller.actor !== null && "credential" in caller.actor ? caller.actor.credential : undefined;
    if (h !== undefined) {
      const entry = entryOf(deps, h);
      out.targetHarness = entry?.id ?? null;
      // A service credential that started a run there lists the runs it started, and no
      // others; one that started none is refused as for a harness this Home does not have.
      if (creating && caller.via === "service" && credential !== undefined && entry !== undefined) {
        if (startedRunIn(entry, caller.principal, credential)) {
          out.runBy = caller.principal;
          out.runByCredential = credential;
        }
      }
    } else if (run !== undefined && EXECUTION_RUN_ID_RE.test(run)) {
      // A supervisor's execution is a stream's only: found in one harness's supervisor
      // ledger, or none. Every other run operation reads canonical runs, so it has none.
      if (op.id === "runs.events") {
        const found = findExecution(deps, run, url.searchParams.get("harness") ?? undefined);
        out.targetHarness = found?.entry.id ?? null;
      } else {
        out.targetHarness = null;
      }
    } else if (run !== undefined) {
      const found = findRun(deps, run, url.searchParams.get("harness") ?? undefined);
      out.targetHarness = found?.entry.id ?? null;
      if (creating && found?.by !== undefined && found.byCredential !== undefined) {
        out.runBy = found.by;
        out.runByCredential = found.byCredential;
      }
    } else if (ref !== undefined) {
      const parsed = parseRef(ref);
      if (!("error" in parsed)) {
        out.targetHarness = parsed.scope === "home" ? null : parsed.scope;
      } else {
        // A bare id: the `?harness=` hint names where, or the handler lists candidates.
        const hint = url.searchParams.get("harness");
        if (hint !== null) out.targetHarness = entryOf(deps, hint)?.id ?? null;
      }
    } else if (cmd !== undefined) {
      const found = commandLedgerOf(deps, cmd, url.searchParams.get("harness") ?? undefined);
      if (found !== undefined && found.harness !== undefined) out.targetHarness = found.harness;
      else if (found === undefined) out.targetHarness = null;
    }
    // One's own token, device or link, or one's own part of their lists.
    if (op.qualifiers.includes("self") && op.id.startsWith("access.") && caller.actor !== null) {
      out.selfScope = true;
    }
    return out;
  };

  const discoverAnonymous = (): Response =>
    exit(200, { protocol: PROTOCOL_ID, signIn: { methods: ["browser", "device"] } });

  return { handle, targetOf, discoverAnonymous, invoke, carryOut };
}

function codeForStatus(status: number): string {
  switch (status) {
    case 400:
    case 413:
    case 422:
      return "invalid";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 412:
      return "precondition_failed";
    case 429:
      return "rate_limited";
    case 501:
      return "unsupported";
    case 503:
      return "unavailable";
    default:
      return "internal";
  }
}
