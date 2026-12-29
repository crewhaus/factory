/**
 * `crewhaus approvals` — the CLI face of the decision service.
 *
 * `list` and `show` read the approvals store under the harness's session root
 * (`foldReadOnly`, never a rewrite). `rules` lists the harness's standing rules, the
 * requests waiting for its owner and the whole-tool allows no record names. Every
 * change — `grant`, `deny`, `supersede`, `defer`, `revoke`, and the standing rule a grant
 * with `--always` makes — goes through control-service's `decisions` and `rules`, the
 * same code Home's routes use, wrapped in a command whose receipt is written first, in
 * the harness's own command ledger.
 * Receipts and control state are kept only in a known harness ({@link isKnownHarness}):
 * in any other directory a change answers without writing anything there.
 *
 * A decision counts by who makes it: the local user, as the member Home's access
 * records link them to. `--by` is a label shown with the decision and grants no
 * authority. A command started by an agent's tool (`CREWHAUS_AGENT_TOOL` set) decides
 * nothing: a person decides approvals. So does one Home runs for someone it did not decide
 * is the owner (`notAPerson`).
 *
 * A request for the settings someone chose for a new harness is listed and shown with what
 * each setting would be and what it is now, to who may decide it, and `grant` shows them
 * again and asks before it writes them.
 *
 * The module has no side effect on import, and its I/O comes through `ApprovalsDeps`,
 * so a test drives it in-process.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { LocalIdentity } from "@crewhaus/access-control";
import {
  APPROVAL_ID_RE,
  type CommandReceipt,
  EXIT_FOR_ERROR,
  EXIT_FOR_REJECTED_RECEIPT,
  isId,
} from "@crewhaus/control-contract";
import {
  type AgreementApprovalRow,
  agreementApprovalState,
  controlPaths,
  readAgreementApprovals,
  readApproverProjection,
  readHarnessIdentity,
} from "@crewhaus/control-records";
import {
  type ControlService,
  DEFAULT_RULE_DAYS,
  type DecisionActor,
  GRANT_KEPT,
  GRANT_NOT_READ,
  MAX_RULE_DAYS,
  type ResolveAnswer,
  type RuleWriteAnswer,
  type Settlement,
  callValues,
  currentLocalIdentity,
  governedAncestorsOf,
  harnessForSessionRoot,
  outcomeOf,
} from "@crewhaus/control-service";
import type { ApprovalSetting, ApprovalSettings } from "@crewhaus/creation-engine";
import { resolveHangarRoot, resolveRegistryRoot } from "@crewhaus/harness-registry";
import { AGENT_TOOL_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import type { ParsedArgs } from "@crewhaus/infra-utils";
import { emptyRuleSet, evaluate } from "@crewhaus/permission-engine";
import { adoptCommandOf, readChange } from "@crewhaus/quality-service";
import {
  DEFAULT_TTL_DAYS,
  type PendingApproval,
  foldReadOnly,
  parseDeferUntil,
} from "@crewhaus/session-store";
import { cliAgreementSettings } from "./agreement-port";
import {
  DEFER_REASON_CODES,
  PRIVATE_INPUT,
  type PrintedApproval,
  SUPERSEDE_REASON_CODES,
  alreadyDecidedMessage,
  formatApprovalDetail,
  formatApprovalsTable,
  invalidReasonMessage,
  listedApprovals,
  withdrawnMessage,
  withoutPrivateInput,
} from "./approvals-cli";
import { directControl, harnessIdOf, liveHarnessDirs } from "./daemon-cmd";
import { notAPerson } from "./owner-check";
import { displayPattern, escapeControls, jsonOut, printable, printableLines } from "./printable";
import { maskedValue } from "./runs-inspect";
import { shellQuote } from "./schedule-generate";

export { displayPattern } from "./printable";

/** Where the store lives under a harness. */
const SESSIONS_SUBDIR = join(".crewhaus", "sessions");

/** The variable a tool's child carries; under it, nothing is decided. */
export { AGENT_TOOL_ENV };

/** What a command started by an agent's tool is told. */
export const AGENT_TOOL_REFUSAL =
  "This command was started by an agent's tool; a person decides approvals.";

/** The line printed when a session root found through the environment names several harnesses. */
export const NO_HARNESS_LINE =
  "Could not tell which harness these approvals belong to; pass --dir <harness> so its approver list applies.";

/**
 * The line printed when no harness names the session root and the working directory is not
 * one. `--dir` reads a harness's own sessions folder, never this one, so it is not advised.
 */
export const NO_HARNESS_FOLDER_LINE =
  "Could not tell which harness these approvals belong to; run this in the harness's folder so its approver list applies.";

/** The line printed when the harness in the working directory decides a root kept outside it. */
export function decidedHereLine(harnessDir: string): string {
  return `These approvals are kept outside the harness's own sessions folder. ${harnessDir} decides them: its approver list applies, and a standing rule made here covers every run of that harness.`;
}

/** The sub-verbs that change something, and so refuse under an agent's tool. */
const CHANGES: ReadonlySet<string> = new Set(["grant", "deny", "supersede", "defer", "revoke"]);

/** `path` with its links followed, or as resolved when it cannot be. */
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Whether `dir` is a harness this CLI may keep receipts and control state in: a live
 * registry row names it (by its real path), it has its own `harness.json`, or it holds
 * a `.crewhaus/` directory (a link an operator made counts). A `crewhaus.yaml` alone
 * does not: with no `.crewhaus/` there is no approval, rule or settings file to act on.
 * Other heads that write a harness's control state may ask the same.
 */
export function isKnownHarness(dir: string, deps: Pick<ApprovalsDeps, "registryDirs">): boolean {
  if (isRegisteredOrIdentified(dir, deps)) return true;
  try {
    return statSync(join(dir, ".crewhaus")).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a live registry row names `dir`, by its real path, or it has its own `harness.json`. */
function isRegisteredOrIdentified(dir: string, deps: Pick<ApprovalsDeps, "registryDirs">): boolean {
  const real = realOrResolved(dir);
  let rows: readonly string[] = [];
  try {
    rows = deps.registryDirs();
  } catch {
    // A registry that cannot be read names no harness.
  }
  return (
    rows.some((row) => realOrResolved(row) === real) || readHarnessIdentity(dir).state !== "absent"
  );
}

/**
 * Whether something besides a `.crewhaus/` folder says `dir` is a harness: the registry,
 * its `harness.json`, its spec, its approver list or the record of its runs. A daemon
 * makes the folders of its tenants root, so `.crewhaus/` above one says nothing about
 * whose tenants they are.
 */
function isNamedHarness(dir: string, deps: Pick<ApprovalsDeps, "registryDirs">): boolean {
  return (
    isRegisteredOrIdentified(dir, deps) ||
    existsSync(join(dir, "crewhaus.yaml")) ||
    existsSync(join(dir, controlPaths(dir).runsDir)) ||
    readApproverProjection(dir).state !== "absent"
  );
}

/** Whether `dir`'s `.crewhaus/` is where this user's CrewHaus keeps its own files. */
function holdsUserState(dir: string, env: ApprovalsDeps["env"]): boolean {
  const state = realOrResolved(join(dir, ".crewhaus"));
  return [join(homedir(), ".crewhaus"), resolveRegistryRoot(env)].some(
    (root) => realOrResolved(root) === state,
  );
}

export type ApprovalsDeps = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** The local user deciding. */
  readonly identity: LocalIdentity;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The session root a tenant scope or `CREWHAUS_SESSION_DIR` names, as a run resolves it. */
  readonly scopedSessionRoot: () => string | undefined;
  /** Whether a person is at a terminal (stdin and stdout). */
  readonly isTTY: () => boolean;
  /** Ask a person a question at the terminal; the line they typed. */
  readonly ask: (question: string) => Promise<string>;
  /** The control service this head acts through. */
  readonly control: ControlService;
  /** The live registered harness directories. */
  readonly registryDirs: () => readonly string[];
  /** A harness directory's id, for a receipt's target. */
  readonly harnessIdOf: (dir: string) => string | undefined;
  readonly now?: () => number;
};

const HELP: readonly string[] = [
  "usage: crewhaus approvals list|show|grant|deny|supersede|defer <id> [--dir <root>] [--by <label>] [--json]",
  "       crewhaus approvals rules [--dir <root>] [--json]",
  "       crewhaus approvals revoke <rule_id> | --legacy <pattern> [--dir <root>]",
  "  list                 all parked approvals under .crewhaus/sessions/, newest first",
  "  show <id>            full detail for one approval (incl. the verbatim tool input)",
  "                       Both also show the settings someone asked the owner for, to the",
  "                       owner: what each would be, and what it is now.",
  "  grant <id> [--once]  record a GRANT — the next run re-issuing the same tool call",
  "                       proceeds pre-approved. --once (default) is one-shot: the",
  "                       runtime consumes the grant on use, so a later identical call",
  "                       re-asks.",
  "  grant <id> --always [--days <n>]",
  "                       grant this call AND make a standing rule for it: an allow that",
  "                       names exactly what this call acted on (its path, URL, command",
  "                       or address), for 30 days unless --days says otherwise (1-365).",
  "                       Only the harness's owner makes one; a member's --always grants",
  "                       this call once and asks the owner, who answers with",
  "                       `crewhaus approvals grant|deny <dec_id>`.",
  "       [--pattern <glob>]",
  "                       the owner, at a terminal, may name a wider glob for the same",
  "                       tool; it shows the approvals it would cover and asks you to",
  "                       type the tool's name.",
  "  grant|deny <dec_id>  answer a member's request for a standing rule, or for the",
  "                       settings they chose for a new harness (the owner). A grant of",
  "                       settings shows them and asks; --yes answers it, and is needed",
  "                       with no terminal and with --json.",
  "  deny <id>            record a DENY — the parked call is refused with a note on resume.",
  "  The first decision on a request wins: a second grant or deny is refused.",
  "  --by <label>         a label shown with the decision; it grants no authority",
  "                       (default: CREWHAUS_USER, else cli). A decision counts as the",
  "                       member Home's access records link your OS user to.",
  "  supersede <id> --reason <code>",
  "                       replace a decision before it is used: a fresh request is",
  "                       parked in its place, to grant or deny.",
  `                       --reason is one of: ${SUPERSEDE_REASON_CODES.join(", ")}`,
  "  defer <id> --until <time> --reason <code>",
  "                       mark a waiting request as deferred until a time with Z or",
  "                       an offset (for example 2026-12-01T09:00:00Z).",
  `                       --reason is one of: ${DEFER_REASON_CODES.join(", ")}`,
  "  rules                the harness's standing rules, the requests waiting for its",
  "                       owner, and whole-tool allows no record keeps, each with its verb.",
  "  revoke <rule_id>     end a standing rule now (the owner). --legacy <pattern> removes",
  "                       a whole-tool allow from .crewhaus/settings.json instead.",
  "  These resolve the parks a headless run creates when a tool permission asks and",
  "  `permissions.ask_mode: pause` (the default) is set.",
];

function str(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
}

/** Every way a change to a request or a rule can end, so that a new one is named here. */
type Outcome =
  | ResolveAnswer["outcome"]
  | "superseded"
  | "deferred"
  | "revoked"
  | "removed"
  | "ended"
  | "recorded";

/** How a decision ends, as its receipt records it. */
function settlementOf(answer: { readonly outcome: Outcome }): Settlement {
  switch (answer.outcome) {
    case "decided":
    case "superseded":
    case "deferred":
    case "revoked":
    case "removed":
      return { state: "succeeded" };
    case "forbidden":
      return { state: "rejected", outcome: outcomeOf("forbidden") };
    case "invalid":
      return { state: "rejected", outcome: outcomeOf("invalid") };
    case "not-found":
      return { state: "rejected", outcome: outcomeOf("not_found") };
    case "already-decided":
    case "ended":
    case "recorded":
      return { state: "rejected", outcome: outcomeOf("already_decided") };
    case "stale":
      return { state: "rejected", outcome: outcomeOf("conflict") };
    case "expired":
      return { state: "rejected", outcome: outcomeOf("precondition_failed") };
    case "unavailable":
      return { state: "failed", outcome: outcomeOf("unavailable") };
  }
}

/** The exit for a refused decision: forbidden is the control band's, any other refusal a rejected receipt's. */
function exitFor(outcome: string): number {
  if (outcome === "unavailable") return EXIT_FOR_ERROR.unavailable;
  return outcome === "forbidden" ? EXIT_FOR_ERROR.forbidden : EXIT_FOR_REJECTED_RECEIPT;
}

type Located =
  | { readonly ok: true; readonly rootDir: string; readonly harnessDir: string | undefined }
  | { readonly ok: false; readonly code: number; readonly message: string };

/**
 * The refusal for a session root inside a governed harness that the harness it was
 * matched to (or none) does not decide. The advice names the governed harness: its folder,
 * where its list decides any session root inside it, and `--dir`, which reaches only its
 * own store.
 */
function liesInsideMessage(rootDir: string, governed: string): string {
  return `the approvals under ${rootDir} lie inside ${governed}, a harness with a list of who may approve, and are decided only as that harness's; run this in ${governed} without --dir, or pass --dir ${governed} for the approvals in its own sessions folder`;
}

/** Whether real path `child` is `parent` or lies inside it. */
function insideReal(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Why the session root `rootDir` may not be decided with `harnessDir`'s approver list,
 * or `undefined` when it may. Every governed harness above the root counts, both where
 * the root is written and where it lands on disk: the root is decided only by one of
 * them, and only when no other governed harness above the root lies inside it, and every
 * other one names the same Home access root as its own list (so the same Home wrote
 * both). A root inside no governed harness is not refused here. Harnesses are compared
 * by their real paths.
 */
function governedRefusal(rootDir: string, harnessDir: string | undefined): string | undefined {
  const governed = governedAncestorsOf(rootDir);
  const nearest = governed[0];
  if (nearest === undefined) return undefined;
  const matched = harnessDir === undefined ? undefined : realOrResolved(harnessDir);
  const own =
    matched === undefined
      ? undefined
      : governed.find((above) => realOrResolved(above.dir) === matched);
  if (matched === undefined || own === undefined) return liesInsideMessage(rootDir, nearest.dir);
  const ownRoot = own.read.state === "present" ? own.read.projection.accessRoot : undefined;
  for (const above of governed) {
    if (above === own) continue;
    if (insideReal(matched, realOrResolved(above.dir))) {
      return liesInsideMessage(rootDir, above.dir);
    }
    const aboveRoot = above.read.state === "present" ? above.read.projection.accessRoot : undefined;
    if (ownRoot === undefined || aboveRoot !== ownRoot) {
      return liesInsideMessage(rootDir, above.dir);
    }
  }
  return undefined;
}

/**
 * The store the run path writes to, and the harness whose approver list decides. An
 * explicit `--dir` wins. With no scoped root, the working directory decides when it is a
 * known harness ({@link isKnownHarness}); otherwise no harness does, and nothing is kept
 * beside the decision. A root a tenant scope or `CREWHAUS_SESSION_DIR` names is matched
 * to the harness it belongs to; one that names several is said so. A root that only
 * harnesses whose own sessions folder lies outside them name is refused when any of them
 * has an approver list, or with `--always` (`--dir` names the harness).
 *
 * A root no harness names (a managed tenant's, under a tenants root of its own) is decided
 * by the working directory when that is a known harness with `.crewhaus/`: its approver
 * list says who may, and `--always` makes the rule there. Anywhere else no harness decides
 * it, and `--always` is refused, since there is no harness to keep the rule in. A folder
 * whose `.crewhaus/tenants` holds the root answers before the working directory only when
 * it is a harness by more than that folder ({@link isNamedHarness}). The folder of the
 * user's own `.crewhaus/` never answers before a harness in the working directory, and is
 * itself a harness here only by the same signs.
 *
 * Whichever way the root is found (`--dir`, the working directory or the environment), a
 * root that lies inside a harness with an approver list is decided only by that harness
 * ({@link governedRefusal}), named with `--dir` or by running in its folder; otherwise it is
 * refused. A refusal writes nothing.
 */
function locate(args: ParsedArgs, deps: ApprovalsDeps, always: boolean): Located {
  const found = matchRoot(args, deps, always);
  if (!found.ok) return found;
  const refused = governedRefusal(found.rootDir, found.harnessDir);
  if (refused !== undefined) {
    return { ok: false, code: EXIT_FOR_ERROR.invalid, message: refused };
  }
  if (found.line !== undefined) deps.stderr(`${printable(found.line)}\n`);
  return { ok: true, rootDir: found.rootDir, harnessDir: found.harnessDir };
}

/** {@link locate}'s match, before the governed-harness check; `line` is what to print about it. */
function matchRoot(
  args: ParsedArgs,
  deps: ApprovalsDeps,
  always: boolean,
): (Located & { readonly ok: false }) | (Located & { readonly ok: true; readonly line?: string }) {
  const dir = str(args, "dir");
  if (dir !== undefined) {
    const harnessDir = resolve(deps.cwd, dir);
    return { ok: true, rootDir: join(harnessDir, SESSIONS_SUBDIR), harnessDir };
  }
  const scoped = deps.scopedSessionRoot();
  if (scoped === undefined) {
    return {
      ok: true,
      rootDir: join(deps.cwd, SESSIONS_SUBDIR),
      harnessDir: isKnownHarness(deps.cwd, deps) ? deps.cwd : undefined,
    };
  }
  // The working directory is a candidate only when it is a known harness with `.crewhaus/`:
  // a directory that only names the root in an environment file decides nothing.
  const cwdHolds =
    isKnownHarness(deps.cwd, deps) &&
    existsSync(join(deps.cwd, ".crewhaus")) &&
    (!holdsUserState(deps.cwd, deps.env) || isNamedHarness(deps.cwd, deps));
  const here = realOrResolved(deps.cwd);
  const holdsTenants = (dir: string): boolean => {
    if (cwdHolds && realOrResolved(dir) === here) return true;
    if (holdsUserState(dir, deps.env)) return !cwdHolds && isNamedHarness(dir, deps);
    return !cwdHolds || isNamedHarness(dir, deps);
  };
  const found = harnessForSessionRoot(scoped, {
    registry: deps.registryDirs,
    ...(cwdHolds ? { cwd: deps.cwd } : {}),
    holdsTenants,
  });
  if (found.state === "one") {
    return { ok: true, rootDir: scoped, harnessDir: found.dir };
  }
  if (found.state === "several") {
    const governed = found.dirs.some((d) => readApproverProjection(d).state !== "absent");
    if (governed || always) {
      return {
        ok: false,
        code: EXIT_FOR_ERROR.invalid,
        message: `the approvals under ${scoped} belong to more than one harness (${found.dirs.join(", ")}); pass --dir <harness> to say which`,
      };
    }
    return { ok: true, rootDir: scoped, harnessDir: undefined, line: NO_HARNESS_LINE };
  }
  if (found.state === "outside") {
    // Harnesses whose own sessions folder lands on the root from outside them: a governed
    // one is decided only through --dir, never without an approver list.
    const governed = found.dirs.some((d) => readApproverProjection(d).state !== "absent");
    if (governed || always) {
      return {
        ok: false,
        code: EXIT_FOR_ERROR.invalid,
        message: `the approvals under ${scoped} lie outside ${found.dirs.join(", ")}, whose sessions folder they are; pass --dir <harness> to decide them as that harness's own`,
      };
    }
    const one = found.dirs.length === 1 ? found.dirs[0] : undefined;
    return {
      ok: true,
      rootDir: scoped,
      harnessDir: one,
      ...(one === undefined ? { line: NO_HARNESS_LINE } : {}),
    };
  }
  // The root matches no harness. Whether a governed one above it leaves it to the working
  // directory is `governedRefusal`'s to say.
  if (cwdHolds) {
    return { ok: true, rootDir: scoped, harnessDir: deps.cwd, line: decidedHereLine(deps.cwd) };
  }
  if (always) {
    return {
      ok: false,
      code: EXIT_FOR_ERROR.invalid,
      message:
        governedRefusal(scoped, undefined) ??
        `--always keeps a standing rule in a harness, and none that the approvals under ${scoped} belong to was found. Run this in the harness's folder, or without --always to grant this call once.`,
    };
  }
  return { ok: true, rootDir: scoped, harnessDir: undefined, line: NO_HARNESS_FOLDER_LINE };
}

/** Run `change` as a receipted command, after this process's one recovery of the harness. */
const recovered = new Set<string>();

async function receipted<T extends { readonly outcome: Outcome }>(
  deps: ApprovalsDeps,
  harnessDir: string | undefined,
  kind: "decisions.resolve" | "decisions.supersede" | "decisions.defer" | "rules.revoke",
  target: string | undefined,
  change: (receipt: CommandReceipt | undefined) => Promise<T>,
): Promise<
  | { readonly value: T; readonly receipt?: CommandReceipt }
  | { readonly refused: string; readonly code: number }
> {
  // With no harness there is no ledger to write a receipt in: the change stands alone.
  if (harnessDir === undefined) return { value: await change(undefined) };
  if (!recovered.has(harnessDir)) {
    recovered.add(harnessDir);
    try {
      await deps.control.commands.recover({ harness: harnessDir });
    } catch {
      // Recovery is the writer's courtesy to the last crash, never a gate on this verb.
    }
  }
  const answer = await deps.control.commands.submit<T>(
    {
      kind,
      ...(target !== undefined ? { target } : {}),
      ledger: { harness: harnessDir },
      via: "cli",
    },
    async (receipt) => {
      const value = await change(receipt);
      return { settle: settlementOf(value), value };
    },
  );
  if (!answer.ok) {
    return { refused: answer.refusal.message, code: EXIT_FOR_ERROR[answer.refusal.code] };
  }
  if (answer.replayed || answer.value === undefined) {
    return { refused: "the command was already recorded", code: EXIT_FOR_REJECTED_RECEIPT };
  }
  return { value: answer.value, receipt: answer.receipt };
}

/** The rule step as a command of its own, so the rule's row carries its receipt. */
function ruleCommand(deps: ApprovalsDeps, harnessDir: string) {
  return async (run: (cmd: string | undefined) => Promise<RuleWriteAnswer>) => {
    const answer = await deps.control.commands.submit<RuleWriteAnswer>(
      { kind: "rules.create", ledger: { harness: harnessDir }, via: "cli" },
      async (receipt) => {
        const made = await run(receipt.id);
        return {
          settle: made.ok
            ? { state: "succeeded" }
            : { state: "failed", outcome: outcomeOf("internal") },
          value: made,
        };
      },
    );
    if (!answer.ok) return { ok: false as const, reason: answer.refusal.message };
    return answer.replayed || answer.value === undefined
      ? { ok: false as const, reason: "the rule's command was already recorded" }
      : answer.value;
  };
}

/**
 * A tool input as the preview shows it: masked as `crewhaus runs inspect` masks a view, its
 * invisible characters kept, since whoever decides sees them as escapes. `crewhaus inbox` shows a
 * request's input the same way.
 */
export function masked(value: unknown): unknown {
  return maskedValue(value, { keepsUnseen: true });
}

/** Approvals in the store a wider glob would also cover: the count, and the first five, masked. */
function widenPreview(
  rootDir: string,
  harnessDir: string,
  tool: string,
  pattern: string,
): { readonly count: number; readonly first: readonly string[] } {
  const folded = foldReadOnly(rootDir);
  const covered = folded.records.filter((record) => {
    if (record.toolName !== tool) return false;
    const values = callValues(tool, record.input, harnessDir);
    return (
      evaluate(
        {
          toolName: tool,
          input: record.input,
          ...(values !== undefined && values !== "no-scoping-argument"
            ? { operativeValues: values }
            : {}),
          readOnly: false,
          destructive: false,
        },
        "default",
        { ...emptyRuleSet, settings: [{ type: "alwaysAllow", pattern, source: "settings" }] },
      ) === "allow"
    );
  });
  return {
    count: covered.length,
    first: withoutPrivateInput(covered.slice(0, 5), { harnessDir, rootDir }).map((record) =>
      record.inputWithheld === true
        ? `  ${record.id}  ${PRIVATE_INPUT}`
        : `  ${record.id}  ${escapeControls(JSON.stringify(masked(record.input ?? null)))}`,
    ),
  };
}

/** What a request asks for, in a line: an allow's pattern, or a delegation rule's action. */
function termsLabel(terms: NonNullable<ResolveAnswer["proposal"]>["terms"]): string {
  return terms.ruleKind === "allow" ? terms.pattern : `delegation of ${terms.action}`;
}

/**
 * The adopt command a grant prints, as `crewhaus changes show` prints it: from the
 * change's own row when this harness holds it, so a change with no held-out check
 * names `--without-holdout`; otherwise from the decision's subject.
 */
function adoptLineOf(
  harnessDir: string | undefined,
  subject: { readonly chg: string; readonly baseRevision: string },
): string {
  const row = harnessDir === undefined ? undefined : readChange(harnessDir, subject.chg);
  return row !== undefined && row.base.revision === subject.baseRevision
    ? adoptCommandOf(row)
    : `crewhaus changes adopt ${subject.chg} --expect ${subject.baseRevision}`;
}

function ruleNote(answer: ResolveAnswer, harnessDir: string | undefined): string {
  if (answer.rule !== undefined) {
    return ` (standing rule ${answer.rule.id}: allows ${displayPattern(answer.rule.pattern)} until ${displayPattern(answer.rule.expiresAt)}; end it with \`crewhaus approvals revoke ${answer.rule.id}${harnessDir !== undefined ? ` --dir ${harnessDir}` : ""}\`)`;
  }
  if (answer.proposal !== undefined && answer.proposal.state === "pending") {
    return ` (once — a standing rule is the owner's to make: asked the owner for ${displayPattern(termsLabel(answer.proposal.terms))} as ${answer.proposal.id})`;
  }
  return "";
}

/** A request for settings as this terminal shows it: what it asks for, to who may decide it. */
type SettingsAsked = {
  readonly row: AgreementApprovalRow;
  readonly state: ReturnType<typeof agreementApprovalState>;
  /** The settings, or why they cannot be shown; none to who may not decide, or once settled. */
  readonly read?: ApprovalSettings;
};

/** The harness's requests for settings, or `undefined` when their record cannot be read. */
async function settingsRequests(
  harnessDir: string | undefined,
  actor: DecisionActor,
  deps: ApprovalsDeps,
  now: number,
  only?: string,
): Promise<readonly SettingsAsked[] | undefined> {
  if (harnessDir === undefined) return [];
  const ledger = readAgreementApprovals(harnessDir);
  if (ledger.state === "unreadable") return undefined;
  const rows = ledger.state === "present" ? ledger.rows : [];
  const decides = rows.length > 0 && deps.control.decisions.mayDecideAgreement(harnessDir, actor);
  const asked: SettingsAsked[] = [];
  for (const row of rows) {
    if (only !== undefined && row.id !== only) continue;
    const state = agreementApprovalState(row, now);
    // A grant that was not written yet waits too.
    const waits = state === "pending" || state === "granted";
    const read =
      waits && decides
        ? await cliAgreementSettings(resolveHangarRoot(deps.env), harnessDir, row.subject)
        : undefined;
    asked.push({ row, state, ...(read !== undefined ? { read } : {}) });
  }
  return asked.sort((a, b) => (a.row.createdAt < b.row.createdAt ? 1 : -1));
}

/** Each setting in a line, with what it names under it; credentials hidden. */
function settingLines(settings: readonly ApprovalSetting[]): string[] {
  const line = (text: string): string => displayPattern(String(masked(text)));
  return settings.flatMap((s) => [
    line(`${s.label}: ${s.consequence} (now: ${s.beforeConsequence})`),
    ...s.details.map((detail) => line(`  - ${detail}`)),
  ]);
}

/** The command that answers a request about the harness at `dir`, typed from anywhere. */
export function approvalsCommand(action: "grant" | "deny" | "show", id: string, dir?: string) {
  return `crewhaus approvals ${action} ${id}${dir !== undefined ? ` --dir ${shellQuote(dir)}` : ""}`;
}

/** One request for settings, as `list` and `show` print it; `dir` is named in its commands. */
function requestLines({ row, state, read }: SettingsAsked, dir: string | undefined): string[] {
  const head = `${row.id}  ${state === "granted" ? "granted, not written yet" : state}  settings someone chose for this harness`;
  if (read === undefined) {
    return [
      head,
      ...(state === "pending" ? ["  Only this harness's owner sees and approves them."] : []),
    ];
  }
  if (read.state !== "ready") {
    const deny =
      state === "pending" ? ` Clear it with: ${approvalsCommand("deny", row.id, dir)}` : "";
    return [
      head,
      read.state === "stale"
        ? `  Out of date, so it cannot be granted: ${read.reason}${deny}`
        : `  ${read.reason}`,
    ];
  }
  return [
    head,
    ...settingLines(read.settings).map((text) => `  ${text}`),
    `  Approve with: ${approvalsCommand("grant", row.id, dir)}`,
    ...(state === "pending" ? [`  Refuse with: ${approvalsCommand("deny", row.id, dir)}`] : []),
  ];
}

/** The same request as JSON, credentials hidden. */
function requestJson({ row, state, read }: SettingsAsked): Record<string, unknown> {
  return {
    id: row.id,
    kind: row.kind,
    state,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    requiredClass: row.requiredClass,
    subject: {
      crs: row.subject.crs,
      rows: row.subject.rows,
      ...(read?.state === "ready" ? { settings: masked(read.settings) } : {}),
      ...(read?.state === "stale" ? { outOfDate: read.reason } : {}),
      ...(read?.state === "unavailable" ? { settingsUnavailable: read.reason } : {}),
    },
  };
}

/**
 * Run `crewhaus approvals <action>`. Answers the exit code; every line goes through
 * `deps`.
 */
export async function runApprovalsCommand(
  args: ParsedArgs,
  action: string,
  deps: ApprovalsDeps,
): Promise<number> {
  const out = (text: string): void => deps.stdout(printableLines(text));
  const fail = (code: number, message: string): number => {
    deps.stderr(`crewhaus: ${printableLines(message)}\n`);
    return code;
  };
  if (args.flags["help"] === true || action === "") {
    out(`${HELP.join("\n")}\n`);
    return 0;
  }
  const agentTool = deps.env[AGENT_TOOL_ENV];
  if (CHANGES.has(action) && agentTool !== undefined && agentTool !== "") {
    return fail(EXIT_FOR_ERROR.forbidden, AGENT_TOOL_REFUSAL);
  }
  // Home runs its jobs as this computer's user, who may not be who asked for the job.
  const notPerson = CHANGES.has(action) ? notAPerson(deps.env) : undefined;
  if (notPerson !== undefined) return fail(EXIT_FOR_ERROR.forbidden, notPerson);
  const json = args.flags["json"] === true;
  const now = deps.now ?? (() => Date.now());

  if (action === "rules" || action === "revoke") {
    const harnessDir = resolve(deps.cwd, str(args, "dir") ?? ".");
    if (action === "rules") return listRules(harnessDir, deps, json);
    return revoke(args, harnessDir, deps);
  }

  const always = args.flags["always"] === true;
  const located = locate(args, deps, always && action === "grant");
  if (!located.ok) return fail(located.code, located.message);
  const { rootDir, harnessDir } = located;
  // A printed command names the harness unless it is the folder the next one is typed in.
  const named =
    str(args, "dir") !== undefined || harnessDir !== resolve(deps.cwd) ? harnessDir : undefined;
  const display = str(args, "by") ?? deps.env["CREWHAUS_USER"] ?? "cli";
  const actor: DecisionActor = { kind: "local", identity: deps.identity, display };
  /** A record as it is printed: without its input when its conversation used private notes. */
  const printed = (record: PendingApproval | null | undefined) =>
    record === null || record === undefined
      ? record
      : withoutPrivateInput([record], { harnessDir, rootDir })[0];
  const UNREAD = "the requests for this harness's owner cannot be read; run `crewhaus doctor` here";

  if (action === "list" || action === "show") {
    const folded = foldReadOnly(rootDir);
    if (folded.state === "unreadable") {
      return fail(
        1,
        `cannot read the approvals under ${rootDir}: ${folded.reason ?? "unreadable"}`,
      );
    }
    if (action === "list") {
      const list = listedApprovals(folded.records, now(), DEFAULT_TTL_DAYS);
      const requests = await settingsRequests(harnessDir, actor, deps, now());
      const open = (requests ?? []).filter((r) => r.state === "pending" || r.state === "granted");
      if (json) {
        const rows = withoutPrivateInput(list, { harnessDir, rootDir });
        out(`${jsonOut([...rows, ...open.map(requestJson)])}\n`);
      } else {
        if (list.length > 0 || open.length === 0) out(formatApprovalsTable(list));
        if (open.length > 0) {
          const gap = list.length > 0 ? "\n" : "";
          out(
            `${gap}waiting for the owner:\n${open.flatMap((r) => requestLines(r, named)).join("\n")}\n`,
          );
        }
      }
      return requests === undefined ? fail(1, UNREAD) : 0;
    }
    const id = args.positional[0];
    if (typeof id !== "string" || id === "")
      return fail(1, "missing <id> — see `crewhaus approvals`");
    if (isId("dec", id)) {
      const requests = await settingsRequests(harnessDir, actor, deps, now(), id);
      if (requests === undefined) return fail(1, UNREAD);
      const request = requests[0];
      if (request !== undefined) {
        const said = json ? jsonOut(requestJson(request)) : requestLines(request, named).join("\n");
        out(`${said}\n`);
        return 0;
      }
    }
    const found = folded.records.find((a: PendingApproval) => a.id === id);
    if (found === undefined) return fail(1, `no approval "${id}" under ${rootDir}`);
    const shown = printed(found) as PrintedApproval;
    out(
      json
        ? `${jsonOut(shown)}\n`
        : formatApprovalDetail(shown, now(), { ignored: folded.ignoredById.get(id) ?? 0 }),
    );
    return 0;
  }

  const id = args.positional[0];
  if (typeof id !== "string" || id === "")
    return fail(1, "missing <id> — see `crewhaus approvals`");
  if (!APPROVAL_ID_RE.test(id) && !isId("dec", id)) {
    return fail(
      EXIT_FOR_ERROR.invalid,
      `invalid approvalId "${id}" — expected appr_<16 hex>, or a request's dec_ id`,
    );
  }
  // With no harness to keep it in, a store that is not there holds nothing to decide,
  // and none is made.
  if (harnessDir === undefined && APPROVAL_ID_RE.test(id) && !existsSync(rootDir)) {
    return fail(EXIT_FOR_REJECTED_RECEIPT, `no approval "${id}" under ${rootDir}`);
  }
  const hrn = harnessDir !== undefined ? deps.harnessIdOf(harnessDir) : undefined;
  const decisionTarget = hrn !== undefined ? `${hrn}/decision/${id}` : undefined;

  if (action === "supersede") {
    const reason = str(args, "reason");
    if (reason === undefined || !SUPERSEDE_REASON_CODES.includes(reason)) {
      return fail(EXIT_FOR_ERROR.invalid, invalidReasonMessage("supersede", reason));
    }
    if (!APPROVAL_ID_RE.test(id)) {
      return fail(
        EXIT_FOR_ERROR.invalid,
        `${id} is a request to the owner; grant or deny it instead`,
      );
    }
    const done = await receipted(deps, harnessDir, "decisions.supersede", decisionTarget, () =>
      deps.control.decisions.supersede({
        ...(harnessDir !== undefined ? { harnessDir } : {}),
        rootDir,
        ref: id,
        reason,
        actor,
        via: "cli",
      }),
    );
    if ("refused" in done) return fail(done.code, done.refused);
    const answer = done.value;
    if (answer.outcome === "not-found")
      return fail(exitFor(answer.outcome), `no approval "${id}" under ${rootDir}`);
    if (answer.outcome === "forbidden") {
      return fail(exitFor(answer.outcome), answer.reason ?? "not allowed to replace this request");
    }
    if (answer.outcome === "unavailable") {
      return fail(exitFor(answer.outcome), answer.reason ?? `${id} was not replaced`);
    }
    const withdrawn =
      answer.record !== null ? withdrawnMessage(id, answer.winner ?? answer.record) : undefined;
    if (withdrawn !== undefined) return fail(EXIT_FOR_REJECTED_RECEIPT, withdrawn);
    if (answer.outcome === "already-decided") {
      return fail(
        EXIT_FOR_REJECTED_RECEIPT,
        `${id} was already replaced by ${answer.winner?.supersededBy ?? "another request"}`,
      );
    }
    if (answer.outcome === "stale" || answer.fresh === undefined) {
      return fail(
        EXIT_FOR_REJECTED_RECEIPT,
        `${id} cannot be replaced: ${answer.reason ?? "it is not open"}`,
      );
    }
    const derived = answer.derivedRules ?? [];
    const ruleNotes = derived
      .map((rule) =>
        rule.revoked
          ? `; standing rule ${rule.id} ended`
          : `; standing rule ${rule.id} still stands: ${rule.verb ?? `crewhaus approvals revoke ${rule.id}`}`,
      )
      .join("");
    out(
      json
        ? `${jsonOut({
            record: printed(answer.record),
            fresh: printed(answer.fresh),
            ...(answer.derivedRules !== undefined ? { derivedRules: answer.derivedRules } : {}),
          })}\n`
        : `superseded ${id} — ${answer.fresh.toolName}; ${answer.fresh.id} now waits for a decision: crewhaus approvals grant|deny ${answer.fresh.id}${ruleNotes}\n`,
    );
    if (answer.ruleError !== undefined) {
      return fail(1, `the supersede stands, but: ${answer.ruleError}`);
    }
    return 0;
  }

  if (action === "defer") {
    const until = str(args, "until");
    if (until === undefined)
      return fail(1, "missing --until <time> (for example 2026-12-01T09:00:00Z)");
    const when = parseDeferUntil(until, now());
    if (typeof when === "string") return fail(1, when);
    const reason = str(args, "reason");
    if (reason === undefined || !DEFER_REASON_CODES.includes(reason)) {
      return fail(1, invalidReasonMessage("defer", reason));
    }
    if (!APPROVAL_ID_RE.test(id))
      return fail(1, `${id} is a request to the owner; it cannot be deferred`);
    const done = await receipted(deps, harnessDir, "decisions.defer", decisionTarget, () =>
      deps.control.decisions.defer({
        ...(harnessDir !== undefined ? { harnessDir } : {}),
        rootDir,
        ref: id,
        until,
        reason,
        actor,
        via: "cli",
      }),
    );
    if ("refused" in done) return fail(done.code, done.refused);
    const answer = done.value;
    if (answer.outcome === "not-found") {
      return fail(exitFor(answer.outcome), `no approval "${id}" under ${rootDir}`);
    }
    if (answer.outcome === "forbidden") {
      return fail(exitFor(answer.outcome), answer.reason ?? "not allowed to defer this request");
    }
    if (answer.outcome === "unavailable") {
      return fail(exitFor(answer.outcome), answer.reason ?? `${id} was not deferred`);
    }
    if (answer.outcome === "expired") return fail(exitFor(answer.outcome), `${id} has expired`);
    if (answer.outcome === "already-decided") {
      return fail(
        exitFor(answer.outcome),
        `${id} is not waiting: ${alreadyDecidedMessage(id, answer.winner ?? answer.record ?? ({} as PendingApproval))}`,
      );
    }
    out(
      json
        ? `${jsonOut(printed(answer.record))}\n`
        : `deferred ${id} until ${answer.record?.deferredUntil ?? until} (${reason})\n`,
    );
    return 0;
  }

  // grant | deny
  const choice: "grant" | "deny" = action === "grant" ? "grant" : "deny";
  if (always && choice !== "grant")
    return fail(EXIT_FOR_ERROR.invalid, "--always applies only to `approvals grant`");
  const daysText = str(args, "days");
  const pattern = str(args, "pattern");
  if ((daysText !== undefined || pattern !== undefined) && !always) {
    return fail(EXIT_FOR_ERROR.invalid, "--days and --pattern apply only with --always");
  }
  let days: number | undefined;
  if (daysText !== undefined) {
    days = /^\d+$/.test(daysText) ? Number(daysText) : Number.NaN;
    if (!(Number.isInteger(days) && days >= 1 && days <= MAX_RULE_DAYS)) {
      return fail(
        EXIT_FOR_ERROR.invalid,
        `--days must be a whole number from 1 to ${MAX_RULE_DAYS} (default ${DEFAULT_RULE_DAYS})`,
      );
    }
  }
  let confirm: string | undefined;
  if (pattern !== undefined) {
    if (!deps.isTTY()) {
      return fail(
        EXIT_FOR_ERROR.invalid,
        "--pattern asks you to confirm at a terminal; run it in one",
      );
    }
    if (harnessDir === undefined)
      return fail(EXIT_FOR_ERROR.invalid, "--pattern needs the harness: pass --dir <harness>");
    if (!deps.control.decisions.mayManageRules(harnessDir, actor)) {
      return fail(EXIT_FOR_ERROR.forbidden, "Needs the owner.");
    }
    const record = foldReadOnly(rootDir).records.find((r) => r.id === id);
    if (record === undefined)
      return fail(EXIT_FOR_REJECTED_RECEIPT, `no approval "${id}" under ${rootDir}`);
    const preview = widenPreview(rootDir, harnessDir, record.toolName, pattern);
    out(
      `${displayPattern(pattern)} also covers ${preview.count} approval(s) in this store${preview.count > 0 ? ":" : "."}\n`,
    );
    for (const line of preview.first) out(`${line}\n`);
    confirm = (
      await deps.ask(
        printable(`Type the tool's name (${record.toolName}) to make this wider rule: `),
      )
    ).trim();
  }

  if (choice === "grant" && isId("dec", id)) {
    const request = (await settingsRequests(harnessDir, actor, deps, now(), id))?.[0];
    // Who may not decide it, and one already settled, are answered by the decision itself.
    if (request?.read !== undefined) {
      const { read, state } = request;
      if (read.state === "unavailable") {
        return fail(
          EXIT_FOR_ERROR.unavailable,
          state === "granted" ? GRANT_KEPT : `${GRANT_NOT_READ} (${read.reason})`,
        );
      }
      if (read.state === "stale" && state === "pending") {
        return fail(
          EXIT_FOR_REJECTED_RECEIPT,
          `${id} is out of date, so nothing was written: ${read.reason} Clear it with: ${approvalsCommand("deny", id, named)}`,
        );
      }
      if (read.state === "ready") {
        const yes = args.flags["yes"] === true;
        if (!yes && (json || !deps.isTTY())) {
          return fail(
            EXIT_FOR_ERROR.invalid,
            `nothing was written: read the settings with \`${approvalsCommand("show", id, named)}\`, then add --yes to approve them`,
          );
        }
        if (!json) out(`${settingLines(read.settings).join("\n")}\n`);
        if (!yes && !/^y(es)?$/i.test((await deps.ask("Approve these settings? [y/N] ")).trim())) {
          out("Nothing was approved.\n");
          return 1;
        }
      }
    }
  }

  const done = await receipted(deps, harnessDir, "decisions.resolve", decisionTarget, () =>
    deps.control.decisions.resolve(
      {
        ...(harnessDir !== undefined ? { harnessDir } : {}),
        rootDir,
        ref: id,
        choice,
        actor,
        via: "cli",
        ...(always ? { always: true } : {}),
        ...(days !== undefined ? { days } : {}),
        ...(pattern !== undefined ? { pattern } : {}),
        ...(confirm !== undefined ? { confirm } : {}),
      },
      harnessDir !== undefined ? { ruleCommand: ruleCommand(deps, harnessDir) } : {},
    ),
  );
  if ("refused" in done) return fail(done.code, done.refused);
  const answer = done.value;
  const isRequest = isId("dec", id);
  switch (answer.outcome) {
    case "not-found":
      return fail(
        exitFor(answer.outcome),
        isRequest
          ? `no request "${id}" in ${harnessDir ?? "this harness"}`
          : `no approval "${id}" under ${rootDir}`,
      );
    case "forbidden":
      return fail(exitFor(answer.outcome), answer.reason ?? "not allowed to decide this request");
    case "invalid":
      return fail(exitFor(answer.outcome), answer.reason ?? "the request is not valid");
    case "unavailable":
      return fail(exitFor(answer.outcome), answer.reason ?? "it could not be written; try again");
    case "expired":
      return fail(exitFor(answer.outcome), `${id} has expired`);
    case "already-decided":
    case "stale":
      if (isRequest || answer.record === null) {
        return fail(
          exitFor(answer.outcome),
          answer.agreement !== undefined && answer.reason !== undefined
            ? `${id} changed nothing: ${answer.reason}`
            : `${id} was already ${answer.proposal?.state ?? answer.adoption?.state ?? answer.agreement?.state ?? "decided"}`,
        );
      }
      return fail(
        exitFor(answer.outcome),
        alreadyDecidedMessage(id, answer.winner ?? answer.record ?? ({} as PendingApproval)),
      );
    case "decided":
      break;
  }
  if (json) {
    out(
      `${jsonOut(
        answer.adoption !== undefined
          ? { adoption: answer.adoption }
          : answer.agreement !== undefined
            ? { agreement: answer.agreement }
            : isRequest
              ? {
                  proposal: answer.proposal,
                  ...(answer.rule !== undefined ? { rule: answer.rule } : {}),
                }
              : printed(answer.record),
      )}\n`,
    );
  } else if (answer.adoption !== undefined) {
    // A change-adoption decision: a grant applies nothing; adopting is its own command.
    out(
      choice === "grant"
        ? `granted ${id} — ${answer.adoption.subject.chg} may be adopted: ${adoptLineOf(harnessDir, answer.adoption.subject)}\n`
        : `denied ${id} — ${answer.adoption.subject.chg} will not be adopted\n`,
    );
  } else if (answer.agreement !== undefined) {
    // The settings someone chose for a new harness: a grant writes them to its spec.
    const rows = answer.agreement.subject.rows.join(", ");
    out(
      choice === "grant"
        ? `granted ${id} — the settings are saved: ${rows}\n`
        : `denied ${id} — the harness keeps the safer settings\n`,
    );
  } else if (isRequest) {
    out(
      `${choice === "grant" ? "granted" : "denied"} ${id} — ${displayPattern(answer.proposal === undefined ? "" : termsLabel(answer.proposal.terms))}${ruleNote(answer, harnessDir)}\n`,
    );
  } else {
    const note = always
      ? ruleNote(answer, harnessDir)
      : choice === "grant"
        ? " (one-shot — the runtime consumes it on the next matching tool call)"
        : "";
    out(
      `${choice === "grant" ? "granted" : "denied"} ${id} — ${answer.record?.toolName ?? ""}${note}\n`,
    );
  }
  if (answer.ruleError !== undefined) {
    return fail(
      1,
      `the decision stands, but its standing rule could not be made: ${answer.ruleError}`,
    );
  }
  return 0;
}

async function listRules(harnessDir: string, deps: ApprovalsDeps, json: boolean): Promise<number> {
  const listing = deps.control.rules.list(harnessDir);
  if (json) {
    deps.stdout(`${jsonOut(listing)}\n`);
    return listing.unreadable.length > 0 ? 1 : 0;
  }
  const lines: string[] = [];
  lines.push(listing.rules.length === 0 ? "standing rules: none" : "standing rules:");
  for (const rule of listing.rules) {
    lines.push(
      `  ${rule.id}  ${displayPattern(rule.pattern)}  until ${displayPattern(rule.expiresAt)}`,
    );
    lines.push(`    ${rule.verb}`);
  }
  if (listing.proposals.length > 0) {
    lines.push("waiting for the owner:");
    for (const proposal of listing.proposals) {
      lines.push(
        `  ${proposal.id}  ${displayPattern(proposal.terms.pattern)}  until ${displayPattern(proposal.terms.expiresAt)}`,
      );
      if (proposal.sessionRoot !== undefined) {
        lines.push(`    asked for an approval kept in ${displayPattern(proposal.sessionRoot)}`);
      }
      for (const verb of proposal.verbs) lines.push(`    ${verb}`);
    }
  }
  if (listing.legacy.length > 0) {
    lines.push("whole-tool allows no record keeps:");
    for (const allow of listing.legacy) {
      lines.push(`  ${displayPattern(allow.pattern)}  — ${allow.note}`);
      lines.push(`    ${displayPattern(allow.verb)}`);
    }
  }
  for (const problem of listing.unreadable) lines.push(`note: ${problem}`);
  // A rule's id, verb, note or a reading problem prints with its controls escaped.
  deps.stdout(`${lines.map(printable).join("\n")}\n`);
  return listing.unreadable.length > 0 ? 1 : 0;
}

async function revoke(args: ParsedArgs, harnessDir: string, deps: ApprovalsDeps): Promise<number> {
  const fail = (code: number, message: string): number => {
    deps.stderr(`crewhaus: ${message}\n`);
    return code;
  };
  const actor: DecisionActor = {
    kind: "local",
    identity: deps.identity,
    display: str(args, "by") ?? deps.env["CREWHAUS_USER"] ?? "cli",
  };
  const legacy = str(args, "legacy");
  const id = args.positional[0];
  if ((legacy === undefined) === (id === undefined)) {
    return fail(
      EXIT_FOR_ERROR.invalid,
      "give one of <rule_id> or --legacy <pattern> — see `crewhaus approvals`",
    );
  }
  const known = isKnownHarness(harnessDir, deps);
  if (legacy !== undefined) {
    // A directory that is no harness has no settings file to remove an allow from.
    if (!known) {
      return fail(
        EXIT_FOR_REJECTED_RECEIPT,
        `no allow ${displayPattern(legacy)} in the settings file`,
      );
    }
    const done = await receipted(deps, harnessDir, "rules.revoke", undefined, () =>
      deps.control.rules.revokeLegacy({ harnessDir, pattern: legacy, actor }),
    );
    if ("refused" in done) return fail(done.code, done.refused);
    const answer = done.value;
    if (answer.outcome === "removed") {
      deps.stdout(`removed the allow ${displayPattern(legacy)} from ${answer.path}\n`);
      return 0;
    }
    if (answer.outcome === "forbidden") return fail(EXIT_FOR_ERROR.forbidden, answer.reason);
    if (answer.outcome === "recorded") {
      return fail(
        EXIT_FOR_REJECTED_RECEIPT,
        `${displayPattern(legacy)} is a standing rule: revoke it by its id (see \`crewhaus approvals rules\`)`,
      );
    }
    if (answer.outcome === "not-found")
      return fail(
        EXIT_FOR_REJECTED_RECEIPT,
        `no allow ${displayPattern(legacy)} in the settings file`,
      );
    return fail(EXIT_FOR_REJECTED_RECEIPT, answer.reason);
  }
  const ruleId = id as string;
  if (!isId("rule", ruleId))
    return fail(EXIT_FOR_ERROR.invalid, `"${ruleId}" is not a rule id (rule_…)`);
  // A directory that is no harness holds no standing rule.
  if (!known) return fail(EXIT_FOR_REJECTED_RECEIPT, `no standing rule ${ruleId} in ${harnessDir}`);
  const hrn = deps.harnessIdOf(harnessDir);
  const done = await receipted(
    deps,
    harnessDir,
    "rules.revoke",
    hrn !== undefined ? `${hrn}/rule/${ruleId}` : undefined,
    () => deps.control.rules.revoke({ harnessDir, id: ruleId, actor }),
  );
  if ("refused" in done) return fail(done.code, done.refused);
  const answer = done.value;
  switch (answer.outcome) {
    case "revoked":
      deps.stdout(
        `revoked ${ruleId} — ${displayPattern(answer.rule.pattern)}${answer.settingsRemoved ? "" : " (another live rule keeps the allow)"}\n`,
      );
      return 0;
    case "forbidden":
      return fail(EXIT_FOR_ERROR.forbidden, answer.reason);
    case "not-found":
      return fail(EXIT_FOR_REJECTED_RECEIPT, `no standing rule ${ruleId} in ${harnessDir}`);
    case "ended":
      return fail(EXIT_FOR_REJECTED_RECEIPT, `${ruleId} has already ended (${answer.rule.state})`);
    case "unavailable":
      return fail(EXIT_FOR_ERROR.unavailable, answer.reason);
  }
}

/**
 * Whether the local user may change what a harness's settings file allows: always on
 * a harness with no approver list, and otherwise only for its owner, as the Home that
 * wrote the list knows them. `undefined` when allowed, else why not.
 */
export function settingsWriteRefusal(
  harnessDir: string,
  deps: Pick<ApprovalsDeps, "control" | "identity">,
): string | undefined {
  const read = readApproverProjection(harnessDir);
  if (read.state === "absent") return undefined;
  if (read.state === "unreadable") {
    return `this harness's list of who may approve cannot be read (${read.reason}); rewrite it with \`crewhaus access sync\``;
  }
  if (read.projection.accessRoot === undefined) {
    return "this harness's list of who may approve does not say which Home wrote it; rewrite it with `crewhaus access sync`";
  }
  return deps.control.decisions.mayManageRules(harnessDir, {
    kind: "local",
    identity: deps.identity,
  })
    ? undefined
    : "Needs the owner.";
}

/** The terminal's answer to one question. */
async function askAtTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((done) => rl.question(printable(question), done));
  } finally {
    rl.close();
  }
}

/** This process's own I/O, for the CLI's dispatch. */
export function defaultApprovalsDeps(scopedSessionRoot: () => string | undefined): ApprovalsDeps {
  const env = process.env;
  return {
    env,
    cwd: process.cwd(),
    identity: currentLocalIdentity(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    scopedSessionRoot,
    isTTY: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: askAtTerminal,
    control: directControl({ env }),
    registryDirs: () => liveHarnessDirs({ env }),
    harnessIdOf: (dir) => harnessIdOf(dir, { env }),
  };
}

/**
 * `crewhaus permissions suggest --apply`'s check before it writes: the exit code when
 * the local user may not change the settings file's permissions here, after saying
 * why; `undefined` when they may.
 */
export function settingsApplyGate(
  harnessDir: string,
  deps: Pick<ApprovalsDeps, "control" | "identity" | "stderr"> = defaultApprovalsDeps(
    () => undefined,
  ),
): number | undefined {
  const refusal = settingsWriteRefusal(harnessDir, deps);
  if (refusal === undefined) return undefined;
  deps.stderr(`crewhaus: --apply refused: ${refusal} .crewhaus/settings.json is unchanged.\n`);
  return EXIT_FOR_ERROR.forbidden;
}
