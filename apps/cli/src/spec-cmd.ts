/**
 * `crewhaus spec set|unset|replace|rev|drafts`: read and change a harness's `crewhaus.yaml`
 * through the same guarded commit Home's editor uses (#515). A change names the revision it
 * was made from, so a file someone else changed in the meantime is never overwritten; the
 * refused change is kept as a draft. These sit beside the registry verbs (`spec put|get|…`)
 * the same word already has.
 *
 * A change to what the harness may do, or one that raises what it may spend, is its owner's.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { LocalIdentity } from "@crewhaus/access-control";
import { EXIT_FOR_ERROR, type ErrorCode } from "@crewhaus/control-contract";
import {
  type ControlService,
  currentLocalIdentity,
  ensureHarnessIdentity,
  outcomeOf,
} from "@crewhaus/control-service";
import {
  HttpError,
  SPEC_SECURITY_PERMISSION,
  UNREADABLE_SPEC_REFUSAL,
  commitSpecBatch,
  commitSpecText,
  harnessPathOf,
  readSpecFile,
  specDraftRows,
  specDraftView,
} from "@crewhaus/hangar-server/spec-commit";
import { openHangarRegistry, resolveHangarRoot, runsOwnCode } from "@crewhaus/harness-registry";
import type { ParseArgsSchema } from "@crewhaus/infra-utils";
import { terminalSafe } from "@crewhaus/run-inspect";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { SPEC_CHANGE_SCHEMA, SPEC_READ_SCHEMA } from "./arg-schemas";
import { directControl, harnessIdOf, resolveHarness } from "./daemon-cmd";
import { parseFamilyArgs } from "./family-args";
import { type OwnerCheck, specOwnerCheck } from "./owner-check";
import { jsonOut } from "./printable";
import type { VerbFlagSpec } from "./verbs";

/** The flags a schema of `arg-schemas.ts` declares, as this file's parser reads them. */
const flagsOf = (schema: ParseArgsSchema): VerbFlagSpec =>
  Object.fromEntries(
    schema.flags.map((flag) => [flag.name, flag.takesValue === true ? "value" : "boolean"]),
  );

const FLAGS = {
  set: flagsOf(SPEC_CHANGE_SCHEMA),
  unset: flagsOf(SPEC_CHANGE_SCHEMA),
  replace: flagsOf(SPEC_CHANGE_SCHEMA),
  rev: flagsOf(SPEC_READ_SCHEMA),
  drafts: flagsOf(SPEC_READ_SCHEMA),
} as const;

type Action = keyof typeof FLAGS;

export const SPEC_EDIT_USAGE = [
  "  crewhaus spec rev                                           the revision of crewhaus.yaml",
  "  crewhaus spec set <path> <json> --expect <rev>              change one setting",
  "  crewhaus spec unset <path> --expect <rev>                   remove one setting",
  "  crewhaus spec replace <file> --expect <rev>                 replace the whole file",
  "       [--confirm-name <name>] [--rationale <why>]            for a change that asks for them",
  "  crewhaus spec drafts [<id>]                                 changes that were not written",
  "       these five take --harness <id or folder> and --json",
];

/** The most drafts a terminal lists. */
const DRAFTS_SHOWN = 50;
/** The longest spec `replace` reads. The commit has its own, lower, limit. */
const MAX_REPLACE_BYTES = 4 * 1024 * 1024;

export type SpecCommandDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly control?: () => ControlService;
  readonly identity?: LocalIdentity;
};

export type SpecCommandOutput = { readonly lines: readonly string[]; readonly exitCode: number };

class SpecCmdError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "invalid",
    readonly more: readonly string[] = [],
  ) {
    super(message);
  }
}

const exitFor = (code: ErrorCode): number => EXIT_FOR_ERROR[code] ?? 1;

const CODES: Readonly<Record<number, ErrorCode>> = {
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  412: "precondition_failed",
  428: "invalid",
};

export async function runSpecEdit(
  action: string,
  argv: readonly string[],
  deps: SpecCommandDeps = {},
): Promise<SpecCommandOutput> {
  const out = await editLines(action as Action, argv, deps).catch((err: unknown) => {
    if (!(err instanceof SpecCmdError)) throw err;
    return {
      lines: [`spec ${action}: ${err.message}`, ...err.more.map((line) => `  ${line}`)],
      exitCode: exitFor(err.code),
    };
  });
  return { ...out, lines: out.lines.map(terminalSafe) };
}

async function editLines(
  action: Action,
  argv: readonly string[],
  deps: SpecCommandDeps,
): Promise<SpecCommandOutput> {
  const args = parseFamilyArgs(`spec ${action}`, argv, FLAGS[action]);
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const json = args.booleans.has("json");
  const agentTool = env[AGENT_TOOL_ENV];
  const writes = action !== "rev" && action !== "drafts";
  if (writes && agentTool !== undefined && agentTool !== "") {
    throw new SpecCmdError(
      "this command was started by an agent's tool; a person does this",
      "forbidden",
    );
  }
  const opts = { env, cwd };
  const harness = resolveHarness(args.values.get("harness")?.[0], opts);
  const hangarRoot = resolveHangarRoot(env);
  const entry = openHangarRegistry({ env }).get(harness.dir) ?? null;
  const contain = (segments: readonly string[]): string => {
    const found = harnessPathOf(harness.dir, hangarRoot, segments);
    if (found.ok) return found.path;
    throw new SpecCmdError("that file is not this harness's own", "not_found");
  };
  const flag = (name: string): string | undefined => args.values.get(name)?.[0];
  const identity = deps.identity ?? currentLocalIdentity();
  let made: ControlService | undefined;
  const control = (): ControlService => {
    made ??= deps.control?.() ?? directControl({ ...opts, identity });
    return made;
  };
  // One answer says both who may make this change and who it is recorded as.
  let asked: ReturnType<typeof specOwnerCheck> | undefined;
  const owner = (): ReturnType<typeof specOwnerCheck> => {
    asked ??= specOwnerCheck(harness.dir, { env, identity, control: control() });
    return asked;
  };
  const context = (body: Readonly<Record<string, unknown>>, principal?: string) => ({
    entry,
    harnessDir: harness.dir,
    adopted: entry !== null && runsOwnCode(entry),
    contain,
    body,
    query: new URLSearchParams(),
    env: {},
    ...(principal !== undefined ? { principal } : {}),
    mayMoveBars: () => owner().ok,
    authorize: () =>
      owner().ok
        ? { allow: true as const, grant: "local" }
        : { allow: false as const, needs: SPEC_SECURITY_PERMISSION, role: null },
  });
  const file = readSpecFile({ contain, entry });

  if (action === "rev") {
    if (!file.present) throw new SpecCmdError("this harness has no crewhaus.yaml", "not_found");
    return { lines: [json ? jsonOut({ rev: file.rev }) : file.rev], exitCode: 0 };
  }
  if (action === "drafts") {
    const id = args.positional[0];
    if (id === undefined) {
      const { rows, total } = specDraftRows(file.path, DRAFTS_SHOWN);
      if (json) return { lines: [jsonOut({ items: rows, total })], exitCode: 0 };
      return {
        lines:
          rows.length === 0
            ? ["No change is waiting as a draft."]
            : [
                ...rows.map((d) => `${d.id}  ${d.at ?? ""}  ${d.writer ?? ""}`),
                ...(total > rows.length ? [`… and ${total - rows.length} older`] : []),
              ],
        exitCode: 0,
      };
    }
    const draft = await specDraftView(context({}), id).catch((err: unknown) => {
      throw err instanceof HttpError ? new SpecCmdError("no such draft", "not_found") : err;
    });
    if (json) return { lines: [jsonOut({ draft })], exitCode: 0 };
    return {
      lines: [
        `${draft.draftId}  ${draft.at ?? ""}  ${draft.writer ?? ""}`,
        `  made from ${draft.baseRev ?? "an unknown revision"}; the file is now ${draft.currentRev}`,
        ...(draft.diff === "" ? ["  It changes nothing now."] : draft.diff.split("\n")),
      ],
      exitCode: 0,
    };
  }

  const expect = flag("expect");
  if (expect === undefined) {
    throw new SpecCmdError("say which revision this change is made from", "invalid", [
      "read it with: crewhaus spec rev",
      "then add: --expect <rev>",
    ]);
  }
  const [first, value, ...extra] = args.positional;
  if (first === undefined || extra.length > 0 || (action === "set") === (value === undefined)) {
    throw new SpecCmdError(
      action === "set"
        ? "name the setting and its value as JSON"
        : action === "unset"
          ? "name the setting to remove"
          : "name the file to write in its place",
    );
  }
  const why = flag("rationale");
  const confirm = flag("confirm-name");
  const head = {
    expectedRev: expect,
    ...(confirm !== undefined ? { confirmName: confirm } : {}),
  };
  const text = action === "replace" ? replacement(resolve(cwd, first)) : undefined;
  const body =
    text !== undefined
      ? head
      : {
          ...head,
          edits: [
            {
              path: first,
              ...(value !== undefined ? { value: jsonValue(value) } : {}),
              ...(why !== undefined ? { rationale: why } : {}),
            },
          ],
        };
  const write = context(body, owner().principal);
  const id = harnessIdOf(harness.dir, opts) ?? madeIdentity(harness.dir);
  const submitted = await control().commands.submit<
    { readonly answer: Record<string, unknown> } | { readonly refused: SpecCmdError }
  >(
    {
      kind: "specs.commit",
      target: `home/harness/${id}`,
      ledger: { harness: harness.dir },
      via: "cli",
      // What a receipt is matched by. The text itself stays out of the ledger.
      body: text !== undefined ? { ...head, replace: text } : body,
    },
    async () => {
      const done = (refused: SpecCmdError) => ({
        settle: { state: "rejected" as const, outcome: outcomeOf(refused.code) },
        value: { refused },
      });
      try {
        const answer =
          text !== undefined
            ? await commitSpecText(write, text, "cli.spec")
            : await commitSpecBatch(write, "cli.spec");
        if (answer["ok"] !== true) {
          return done(notAccepted(String(answer["reason"] ?? NOT_ACCEPTED), answer["issues"]));
        }
        return { settle: { state: "succeeded" as const }, value: { answer } };
      } catch (err) {
        if (err instanceof SpecCmdError) return done(err);
        if (err instanceof HttpError) return done(refusedAs(err, file.specName, owner()));
        throw err;
      }
    },
  );
  if (!submitted.ok) throw new SpecCmdError(submitted.refusal.message, submitted.refusal.code);
  const settled = submitted.replayed ? undefined : submitted.value;
  if (settled !== undefined && "refused" in settled) throw settled.refused;
  const answer = settled?.answer ?? {};
  if (json) {
    return {
      lines: [
        jsonOut({
          receipt: submitted.receipt,
          rev: answer["rev"],
          changed: answer["wrote"] === true,
          ...(typeof answer["registered"] === "string" ? { version: answer["registered"] } : {}),
        }),
      ],
      exitCode: 0,
    };
  }
  return {
    lines: [
      answer["wrote"] === true ? "Saved." : "The spec already says this; nothing was written.",
      `  revision ${String(answer["rev"])}`,
      `  receipt ${submitted.receipt.id}`,
    ],
    exitCode: 0,
  };
}

function madeIdentity(dir: string): string {
  const made = ensureHarnessIdentity(dir);
  if (!made.ok) throw new SpecCmdError(`this harness has no id: ${made.reason}`, "unavailable");
  return made.id;
}

function jsonValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SpecCmdError("the value is JSON; write text in double quotes", "invalid", [
      `for example: '"${text.length <= 40 ? text.replace(/["\\]/g, "") : "text"}"'`,
    ]);
  }
}

function replacement(path: string): string {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new SpecCmdError("that file is not here", "not_found");
  }
  if (statSync(path).size > MAX_REPLACE_BYTES) throw new SpecCmdError("that file is too large");
  return readFileSync(path, "utf8");
}

const NOT_ACCEPTED = "the spec does not accept that change";

/**
 * A change the spec refused, each thing said once: the reason alone, or that it was refused
 * and then every setting at fault with what is wrong there. The editor's reason is those
 * same messages in one line, so it is not repeated above them.
 */
function notAccepted(reason: string, issues: unknown, code: ErrorCode = "invalid"): SpecCmdError {
  const rows = (Array.isArray(issues) ? issues : [])
    .slice(0, 20)
    .map((issue: { path?: unknown; message?: unknown }) => ({
      at: Array.isArray(issue.path) ? issue.path.join(".") : "",
      message: String(issue.message ?? ""),
    }));
  if (rows.length === 0) return new SpecCmdError(reason, code);
  const lead = rows.some((row) => reason.includes(row.message)) ? NOT_ACCEPTED : reason;
  return new SpecCmdError(
    lead,
    code,
    rows
      .filter((row) => row.message !== lead)
      .map((row) => `${row.at === "" ? "spec" : row.at}: ${row.message}`),
  );
}

/** A refusal of the editor's, as a terminal says it: what happened, and what to type next. */
function refusedAs(
  err: { readonly status: number; readonly message: string; readonly body?: unknown },
  name: string,
  owner: OwnerCheck,
): SpecCmdError {
  const body = (err.body ?? {}) as Readonly<Record<string, unknown>>;
  const code = CODES[err.status] ?? "invalid";
  if (err.status === 412) {
    const current = (body["current"] ?? {}) as Readonly<Record<string, unknown>>;
    return new SpecCmdError("the spec changed since that revision; nothing was written", code, [
      ...(typeof current["rev"] === "string" ? [`it is now ${current["rev"]}`] : []),
      ...(typeof current["draftId"] === "string"
        ? [`your change is kept: crewhaus spec drafts ${current["draftId"]}`]
        : []),
    ]);
  }
  if (err.status === 409 && err.message.includes('"confirmName"')) {
    return new SpecCmdError("this change needs the spec's name, typed", code, [
      ...(typeof body["warning"] === "string" && body["warning"] !== "" ? [body["warning"]] : []),
      `add: --confirm-name ${JSON.stringify(name)}`,
    ]);
  }
  if (body["needs"] === SPEC_SECURITY_PERMISSION && !owner.ok) {
    return new SpecCmdError(
      owner.reason,
      code,
      err.message === UNREADABLE_SPEC_REFUSAL ? [UNREADABLE_SPEC_REFUSAL] : [],
    );
  }
  return notAccepted(err.message, body["issues"], code);
}
