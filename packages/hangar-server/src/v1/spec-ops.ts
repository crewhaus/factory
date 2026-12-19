/**
 * A harness's spec through the API (#515): `specs.get`, `specs.commit` and the kept drafts.
 * Thin over the editor's own read and its one guarded commit, so a change sent here meets
 * every rule a change made in Home does: the revision it was made from, hidden values never
 * written back, typed names, spending and security edits, and a spec this Home may only read.
 * Every text is masked as Home shows it, and a write is never computed from a masked read.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ErrorCode, SpecCommitRequest } from "@crewhaus/control-contract";
import { outcomeOf } from "@crewhaus/control-service";
import { type HangarHarnessEntry, runsOwnCode } from "@crewhaus/harness-registry";
import { DRAFT_ID_RE, readSpecDraft, specStateDir } from "@crewhaus/spec-patch/commit";
import { harnessPathOf } from "../harness-paths";
import { HttpError } from "../http";
import { maskSpecYaml } from "../mask";
import {
  type SpecWriteContext,
  checkSpec,
  commitSpecBatch,
  commitSpecText,
  readOnlyOf,
  readSpecFile,
  specDraftView,
} from "../spec-edit";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { fleetSnapshot } from "./lists";
import { harnessOf, liveDirOr409 } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";

type Seen = { readonly entry: HangarHarnessEntry; readonly dir: string };

/** Every file the spec's reads and writes open, held inside the harness. */
export function containIn(dir: string, hangarRoot: string) {
  return (segments: readonly string[]): string => {
    const found = harnessPathOf(dir, hangarRoot, segments);
    if (found.ok) return found.path;
    throw found.reason === "escapes"
      ? new V1Error({
          status: 404,
          code: "not_found",
          reason: "path_escapes",
          message: "That file is not inside this harness.",
        })
      : new V1Error({
          status: 403,
          code: "forbidden",
          reason: "home_records",
          message: "That file holds Home's own records and is not served here.",
        });
  };
}

function seen(ctx: V1Context): Seen {
  const entry = harnessOf(ctx);
  return { entry, dir: liveDirOr409(entry) };
}

/** What the editor's functions need of a request, made from this one. */
function writeContext(ctx: V1Context, { entry, dir }: Seen): SpecWriteContext {
  return {
    entry,
    harnessDir: dir,
    adopted: runsOwnCode(entry),
    contain: containIn(dir, ctx.deps.hangarRoot),
    body: ctx.body,
    query: ctx.url.searchParams,
    // The environment a spec's own check reads names from: none, so no value can be shown.
    env: {},
    principal: ctx.access.caller.principal,
    authorize: (permission, target) =>
      ctx.access.authorize(permission, target ?? { harness: entry.id }),
  };
}

const getSpec: V1Handler = async (ctx) => {
  const at = seen(ctx);
  const view = writeContext(ctx, at);
  const file = readSpecFile(view);
  const check = file.present ? await checkSpec(view, file.text, "issues") : undefined;
  return {
    status: 200,
    body: {
      harness: at.entry.id,
      present: file.present,
      specName: file.specName,
      target: file.present ? file.target : null,
      yaml: maskSpecYaml(file.text),
      rev: file.rev,
      readOnly: check === undefined ? null : readOnlyOf(check, view),
      truncated: file.truncated,
    },
    scrubDir: at.dir,
  };
};

type Committed = { readonly rev: string; readonly version?: string; readonly changed: boolean };
type Ended = Committed | { readonly refused: V1Error };

const STATUS_CODES: Readonly<Record<number, ErrorCode>> = {
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  412: "precondition_failed",
};

/** A refusal the editor answers, as this API says it: the same words, reason and draft. */
function refusedAs(err: unknown): V1Error | undefined {
  if (err instanceof V1Error) return err;
  if (!(err instanceof HttpError)) return undefined;
  const body = (err.body ?? {}) as Readonly<Record<string, unknown>>;
  const word = (name: string): Record<string, string> =>
    typeof body[name] === "string" ? { [name]: body[name] as string } : {};
  return new V1Error({
    status: err.status,
    code: STATUS_CODES[err.status] ?? "invalid",
    reason:
      typeof body["reason"] === "string"
        ? (body["reason"] as string)
        : err.status === 412
          ? "revision"
          : typeof body["code"] === "string"
            ? (body["code"] as string)
            : "edit_refused",
    message: err.message,
    ...word("needs"),
    ...word("verb"),
    ...(body["current"] !== undefined ? { current: body["current"] } : {}),
    details: body,
  });
}

const commit: V1Handler = async (ctx) => {
  const at = seen(ctx);
  const body = ctx.body as unknown as SpecCommitRequest;
  if ((body.edits === undefined) === (body.replace === undefined)) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "Send the edits, or the whole spec to replace it with. Give one of them.",
    });
  }
  const command = { target: `home/harness/${at.entry.id}`, ledger: { harness: at.dir } } as const;
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) return acceptedAnswer(replay, {}, at.dir);
  const context = writeContext(ctx, at);
  // One reason for the whole change is kept with each edit that gives none of its own.
  const write =
    body.edits === undefined || body.rationale === undefined
      ? context
      : {
          ...context,
          body: {
            ...context.body,
            edits: body.edits.map((edit) => ({ rationale: body.rationale, ...edit })),
          },
        };
  const submitted = await submitCommand<Ended>(ctx, {
    ...command,
    effect: async () => {
      try {
        const answer =
          body.replace !== undefined
            ? await commitSpecText(write, body.replace, "home.spec")
            : await commitSpecBatch(write, "home.spec");
        if (answer["ok"] !== true) {
          throw new V1Error({
            status: 422,
            code: "invalid",
            reason: String(answer["reason"] ?? "edit_rejected"),
            message: String(answer["message"] ?? "The spec does not accept that change."),
            details: { issues: answer["issues"] ?? [] },
          });
        }
        const version = answer["registered"];
        return {
          settle: {
            state: "succeeded" as const,
            effects: [{ kind: "spec", ref: command.target, status: "done" as const }],
          },
          value: {
            rev: String(answer["rev"]),
            ...(typeof version === "string" ? { version } : {}),
            changed: answer["wrote"] === true,
          },
        };
      } catch (err) {
        const refused = refusedAs(err);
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
  return acceptedAnswer(submitted, value ?? {}, at.dir);
};

/** The most drafts one list answers. */
const DRAFTS_CAP = 200;

const drafts: V1Handler = async (ctx) => {
  const at = seen(ctx);
  const contain = containIn(at.dir, ctx.deps.hangarRoot);
  const file = readSpecFile({ contain, entry: at.entry });
  let names: string[] = [];
  try {
    names = readdirSync(join(specStateDir(file.path), "drafts"));
  } catch {
    // No draft was ever kept.
  }
  const ids = names
    .map((name) => name.replace(/\.json$/, ""))
    .filter((id) => DRAFT_ID_RE.test(id))
    .sort()
    .reverse();
  const limit = ctx.query["limit"] === undefined ? 50 : Number(ctx.query["limit"]);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > DRAFTS_CAP ||
    ctx.query["cursor"] !== undefined
  ) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: ctx.query["cursor"] !== undefined ? "cursor" : "limit",
      message: `limit is 1 to ${DRAFTS_CAP}; this list is one page and takes no cursor.`,
    });
  }
  const items = ids.slice(0, limit).flatMap((id) => {
    const draft = readSpecDraft(file.path, id);
    return draft === undefined
      ? []
      : [
          {
            id,
            at: typeof draft.at === "string" ? draft.at : null,
            writer: typeof draft.writer === "string" ? draft.writer : null,
            baseRev: typeof draft.baseRev === "string" ? draft.baseRev : null,
          },
        ];
  });
  return {
    status: 200,
    body: {
      items,
      snapshotAt: fleetSnapshot(0),
      ...(ids.length > limit
        ? { truncated: { reason: "page_limit", verb: "crewhaus spec drafts" } }
        : {}),
      ...(items.length === 0
        ? { empty: { reason: "no-data", remedy: "No change is waiting as a draft." } }
        : {}),
    },
    scrubDir: at.dir,
  };
};

const draft: V1Handler = async (ctx) => {
  const at = seen(ctx);
  const {
    draftId,
    at: when,
    ...view
  } = await specDraftView(writeContext(ctx, at), ctx.params["draft"] ?? "");
  return {
    status: 200,
    body: { id: draftId, at: when, harness: at.entry.id, ...view },
    scrubDir: at.dir,
  };
};

export const SPEC_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "specs.get": getSpec,
  "specs.commit": commit,
  "specs.drafts.list": drafts,
  "specs.drafts.get": draft,
};
