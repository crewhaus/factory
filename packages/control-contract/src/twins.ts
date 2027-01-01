/**
 * CLI twins: the exact command that does what an operation does, from a closed
 * vocabulary, never manufactured. A template's `argv` starts at the noun; a flag
 * is a `--flag {param}` pair, or a flag on its own. `renderTwin` fills a template in and `parseTwin` maps
 * a command line back to its params, so one type serves both directions.
 */
import {
  ATTENTION_ACT_CHOICES,
  ATTENTION_ID_RE,
  DISMISS_REASONS,
  ENVIRONMENT_NAME_RE,
  NOTIFICATION_SINK_NAMES,
  SPEC_NAME_RE,
  SPEC_VERSION_RE,
} from "./areas/attention.js";
import { DEFER_REASONS, OPERATOR_SUPERSEDE_REASONS } from "./areas/core.js";
import {
  AGREEMENT_PRESETS,
  CONNECTION_BINDING_RE,
  CONNECTION_SCOPES,
  CREATION_OUTCOMES,
  CREATION_QUESTION_RE,
  ISO_WEEK_RE,
  REPO_SLUG_RE,
  SPEC_DRAFT_ID_RE,
} from "./areas/creation.js";
import { DELEGATION_ACTIONS } from "./areas/delegation.js";
import { CONTEXT_CALL_RE, WHY_ACTION_RE } from "./areas/inspection.js";
import { PLUGIN_NAME_RE } from "./areas/integrations.js";
import { TRASH_STAMP_RE } from "./areas/knowledge.js";
import { CRITERION_ID_RE, PERSON_CHANGE_REASONS } from "./areas/quality.js";
import { BUDGET_EXTEND_REASONS } from "./areas/runtime-budget.js";
import { CORRECTION_SCOPES, DECLINE_REASONS } from "./areas/runtime-work.js";
import type { CliTwin } from "./areas/types.js";
import {
  APPROVAL_ID_RE,
  CANONICAL_RUN_ID_RE,
  DEPLOYMENT_ID_RE,
  GRAPH_CHECKPOINT_ID_RE,
  GRAPH_RUN_ID_RE,
  HARNESS_ID_RE,
  SESSION_ID_RE,
} from "./ids.js";
import { KNOWLEDGE_ID_PATTERN } from "./knowledge.js";
import { LANE_ID_RE } from "./refs.js";
import { deepFreeze } from "./util.js";

export type { CliTwin } from "./areas/types.js";

/** Only the verbs a twin uses. */
export const CLI_VERBS = deepFreeze({
  harness: ["list", "show"],
  daemon: [
    "start",
    "stop",
    "restart",
    "drain",
    "pause",
    "resume",
    "disable",
    "enable",
    "status",
    "wake",
  ],
  approvals: ["show", "grant", "deny", "supersede", "defer", "rules", "revoke"],
  deploy: ["activate", "gates", "rollback", "list", "approve"],
  compile: ["crewhaus.yaml"],
  rehearse: ["run", "list", "show"],
  access: ["members", "tokens", "revoke", "unlink"],
  commands: ["list", "show"],
  runs: ["list", "show", "cancel", "resume", "inspect", "retry"],
  people: [
    "init",
    "keys",
    "list",
    "add",
    "show",
    "note",
    "edit",
    "review",
    "export",
    "activity",
    "erase",
    "grant",
    "grants",
    "revoke",
  ],
  changes: ["check", "adopt", "decline", "withdraw", "rollback", "list", "show"],
  datasets: ["holdout", "list", "uses"],
  "eval-report": ["baseline", "history", "trends"],
  criteria: ["list", "show"],
  plugins: ["grants", "revoke"],
  delegations: ["list", "show", "preview", "propose", "pause", "revoke", "apply"],
  permissions: ["classes", "preview"],
  inbox: [
    "list",
    "show",
    "stats",
    "decide",
    "assign",
    "unassign",
    "defer",
    "undefer",
    "snooze",
    "dismiss",
    "reopen",
    "acknowledge",
  ],
  notify: ["status", "test", "digest"],
  work: [
    "list",
    "show",
    "add",
    "edit",
    "accept",
    "decline",
    "cancel",
    "reopen",
    "start",
    "adopt",
    "rank",
    "publish",
    "merge",
    "revert",
    "decline-reason",
  ],
  workspace: ["list", "show"],
  budget: ["show", "history", "extend"],
  hangar: ["status"],
  repo: ["list", "show", "add", "remove", "bind", "unbind", "sync", "grant", "ungrant"],
  github: ["status", "connect", "install", "sync", "refresh", "disconnect"],
  project: ["discover", "sources", "exclude", "outcomes", "reports", "report", "usage"],
  create: [
    "catalog",
    "list",
    "show",
    "start",
    "exclude",
    "discover",
    "reflect",
    "answer",
    "agree",
    "generate",
    "build",
    "rehearse",
    "gates",
    "activate",
    "resume",
    "cancel",
    "cleanup",
  ],
  spec: ["rev", "drafts"],
  knowledge: ["status", "list", "show", "why", "usage", "reindex"],
  memory: ["forget"],
  lessons: ["retire"],
  state: ["restore"],
} as const);

/**
 * What each placeholder accepts.
 *
 * `{hrn}` is a harness id, never a slug. `{dir}` is a directory D whose
 * `D/.crewhaus/sessions` holds the decision, so a moved session root shows no twin.
 * It is non-empty, has no control character and no leading `-`, so it can never
 * read as a flag. `{psn}`, `{pcl}` and `{pgr}` are a profile's, a note's and a profile
 * grant's ids, `{kind}` a
 * profile kind, `{area}` a note's area and `{verdict}` a review that needs no
 * further argument. `{supersedeReason}` is one of the reasons a person may give to
 * supersede a decision, and `{rule}` a standing rule's id. `{chg}` is a change
 * record's id, `{rev}` a content revision (`sha256:` and 64 hex), `{changeReason}`
 * a reason a person may give to decline or withdraw a change, `{dataset}` a
 * dataset name, `{fraction}` a holdout share above 0 and at most 0.5,
 * `{evalRun}` an eval run's id and `{criterion}` a criterion's id. `{usd}` is a raise in dollars, and `{budgetReason}`
 * one of the reasons a person may give for it.
 *
 * `{grt}`, `{inv}`, `{crd}` and `{lnk}` are a grant's, an invite's, a token's and a
 * link's ids, and `{cmd}` a command receipt's, each its own id grammar. `{until}` is an
 * ISO date and time with `Z` or an offset, and `{deferReason}` one of the reasons a
 * person may give to defer a decision. `{plugin}` is a plugin's name, the manifest
 * name grammar.
 *
 * `{delegationAction}` is one of the actions a delegation rule may cover.
 *
 * `{run}` is a run's canonical id (`run_` and 26 characters), the id the run ledger
 * keys a run by; an execution's `run_<16 hex>` never fits it.
 *
 * `{att}` is an attention item's id, `att_` and 26 characters derived from what it is about.
 * `{attChoice}` is a choice the inbox carries out, `{prn}` a member's id and
 * `{dismissReason}` one of the reasons a person may set a problem aside for. `{grun}` is a
 * graph run's id, `{ckpt}` the checkpoint its pause saved, and `{graphDecision}` one of the
 * two words a command may settle that pause with. `{specName}`, `{env}` and `{version}` are a registered spec, an environment and a
 * version of it, each a name that can never read as a flag.
 * `{wi}` and `{belowWi}` are work items' ids. `{declineReason}` is one of the reasons a
 * person may give to decline a proposal, and `{correctionScope}` how far a ranking
 * correction reaches. `{workSource}` is a source the CLI can adopt: a continuity goal
 * (`continuity-goal:goal-NNNN`) or an issue (`github-issue:<owner>/<repo>#<n>`). A Thredz
 * task is adopted from Home, which holds the Thredz session, so it renders no twin.
 *
 * `{appName}` is the name Home gives its GitHub App: `CrewHaus Home`, or `CrewHaus for` and
 * an account or organization's login.
 *
 * `{con}` is a repository connection's id and `{src}` a project source's. `{binding}` is a
 * harness's name for a bound repository, `{scope}` what the harness may do with it,
 * `{repoSlug}` a hosted repository as `owner/name` and `{week}` a weekly report's ISO week.
 *
 * `{crs}` is a creation session's id and `{csrc}` one source in its tray. `{outcome}` is what
 * the person wants help with, `{question}` one of its questions and `{answer}` the person's
 * answer to it: one line of their own words, never starting like a flag, and empty where
 * nothing is an answer. `{preset}` is how
 * much the harness does on its own. `{draft}` is a kept spec draft's id. `{folderName}` is the
 * name of a harness's folder, typed to remove it: one name, never a path.
 *
 * `{revocationTarget}` is what a revocation names: a grant's, an invite's or a token's id, or a
 * member's or service's `prn_` id.
 *
 * `{sink}` is where a notice goes: one of the closed sink names (`in-app`, `os`, `webhook`,
 * `email`, `slack`).
 *
 * `{action}` is a step of a run to explain (`tool:`, `answer:`, `model:` or `turn:` and its
 * 16-hex span id), `{call}` a model call's number or `all`, and `{sess}` a session's id.
 *
 * `{item}` is the id of something a harness knows, `{fact}` a fact's own id and `{lesson}` a
 * lesson's, and `{stamp}` names a snapshot in the working memory's trash.
 *
 * `{lane}` is a daemon's timer lane: `heartbeat`, `schedule` or `schedule:<name>`, the one
 * lane grammar. `{wiRev}` is a work item's revision, the positive integer a person read it
 * at and an edit, an acceptance or a reopening expects: not `{rev}`, which is a content
 * revision.
 */
export const TWIN_PLACEHOLDERS = deepFreeze({
  "{hrn}": HARNESS_ID_RE,
  "{appr}": APPROVAL_ID_RE,
  "{choice}": /^(?:grant|deny)$/,
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  "{dir}": /^[^\x00-\x1f\x7f-][^\x00-\x1f\x7f]*$/,
  "{dep}": DEPLOYMENT_ID_RE,
  /** The deployment a rollback leaves. */
  "{from}": DEPLOYMENT_ID_RE,
  "{psn}": /^psn_[0-9a-hjkmnp-tv-z]{26}$/,
  "{pcl}": /^pcl_[0-9a-hjkmnp-tv-z]{26}$/,
  "{pgr}": /^pgr_[0-9a-hjkmnp-tv-z]{26}$/,
  "{kind}": /^(?:personal|audience|synthetic)$/,
  "{area}": /^[a-z][a-z0-9-]{0,39}$/,
  "{verdict}": /^(?:keep|reject|reopen)$/,
  "{supersedeReason}": new RegExp(`^(?:${OPERATOR_SUPERSEDE_REASONS.join("|")})$`),
  "{rule}": /^rule_[0-9a-hjkmnp-tv-z]{26}$/,
  "{chg}": /^chg_[0-9a-hjkmnp-tv-z]{26}$/,
  "{rev}": /^sha256:[0-9a-f]{64}$/,
  "{changeReason}": new RegExp(`^(?:${PERSON_CHANGE_REASONS.join("|")})$`),
  "{dataset}": /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/,
  "{fraction}": /^0?\.(?!0+$)(?:[0-4][0-9]{0,3}|50{0,3})$/,
  "{evalRun}": /^run_[0-9a-f]{16}$/,
  "{criterion}": CRITERION_ID_RE,
  "{grt}": /^grt_[0-9a-hjkmnp-tv-z]{26}$/,
  "{inv}": /^inv_[0-9a-hjkmnp-tv-z]{26}$/,
  "{crd}": /^crd_[0-9a-hjkmnp-tv-z]{26}$/,
  "{lnk}": /^lnk_[0-9a-hjkmnp-tv-z]{26}$/,
  "{cmd}": /^cmd_[0-9a-hjkmnp-tv-z]{26}$/,
  "{until}": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/,
  "{deferReason}": new RegExp(`^(?:${DEFER_REASONS.join("|")})$`),
  "{plugin}": PLUGIN_NAME_RE,
  "{delegationAction}": new RegExp(`^(?:${DELEGATION_ACTIONS.join("|")})$`),
  "{run}": CANONICAL_RUN_ID_RE,
  "{att}": ATTENTION_ID_RE,
  "{attChoice}": new RegExp(`^(?:${ATTENTION_ACT_CHOICES.join("|")})$`),
  "{prn}": /^prn_[0-9a-hjkmnp-tv-z]{26}$/,
  "{revocationTarget}": /^(?:grt|inv|crd|prn)_[0-9a-hjkmnp-tv-z]{26}$/,
  "{dismissReason}": new RegExp(`^(?:${DISMISS_REASONS.join("|")})$`),
  "{grun}": GRAPH_RUN_ID_RE,
  "{ckpt}": GRAPH_CHECKPOINT_ID_RE,
  "{graphDecision}": /^(?:approve|reject)$/,
  "{specName}": SPEC_NAME_RE,
  "{env}": ENVIRONMENT_NAME_RE,
  "{version}": SPEC_VERSION_RE,
  "{wi}": /^wi_[0-9a-hjkmnp-tv-z]{26}$/,
  "{belowWi}": /^wi_[0-9a-hjkmnp-tv-z]{26}$/,
  "{declineReason}": new RegExp(`^(?:${DECLINE_REASONS.join("|")})$`),
  "{correctionScope}": new RegExp(`^(?:${CORRECTION_SCOPES.join("|")})$`),
  "{workSource}":
    /^(?:continuity-goal:goal-\d{4}|github-issue:[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9})$/,
  // A raise in dollars: a positive amount with at most two decimals, never a flag.
  "{usd}": /^(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{1,2})?$/,
  "{budgetReason}": new RegExp(`^(?:${BUDGET_EXTEND_REASONS.join("|")})$`),
  "{action}": WHY_ACTION_RE,
  "{call}": CONTEXT_CALL_RE,
  "{sess}": SESSION_ID_RE,
  "{con}": /^con_[0-9a-hjkmnp-tv-z]{26}$/,
  "{appName}": /^CrewHaus (?:Home|for [A-Za-z0-9][A-Za-z0-9-]{0,38})$/,
  "{src}": /^src_[0-9a-hjkmnp-tv-z]{26}$/,
  "{binding}": CONNECTION_BINDING_RE,
  "{scope}": new RegExp(`^(?:${CONNECTION_SCOPES.join("|")})$`),
  "{repoSlug}": REPO_SLUG_RE,
  "{week}": ISO_WEEK_RE,
  "{crs}": /^crs_[0-9a-hjkmnp-tv-z]{26}$/,
  "{csrc}": /^csrc_[0-9a-hjkmnp-tv-z]{26}$/,
  "{rh}": /^rh_[0-9a-hjkmnp-tv-z]{26}$/,
  "{outcome}": new RegExp(`^(?:${CREATION_OUTCOMES.join("|")})$`),
  "{question}": CREATION_QUESTION_RE,
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  "{answer}": /^(?:[^\x00-\x1f\x7f-][^\x00-\x1f\x7f]{0,1999})?$/,
  "{preset}": new RegExp(`^(?:${AGREEMENT_PRESETS.join("|")})$`),
  "{draft}": SPEC_DRAFT_ID_RE,
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  "{folderName}": /^[^\x00-\x1f\x7f/\\-][^\x00-\x1f\x7f/\\]{0,254}$/,
  "{lane}": LANE_ID_RE,
  "{wiRev}": /^[1-9][0-9]{0,8}$/,
  "{sink}": new RegExp(`^(?:${NOTIFICATION_SINK_NAMES.join("|")})$`),
  "{item}": new RegExp(`^${KNOWLEDGE_ID_PATTERN}$`),
  "{fact}": /^mem_[0-9a-f]{16}$/,
  "{lesson}": /^l[0-9a-f]{16}$/,
  "{stamp}": TRASH_STAMP_RE,
});

export type TwinParams = Readonly<Record<string, string>>;

export type RenderedTwin =
  | { readonly argv: readonly string[] }
  | { readonly missing: readonly string[] }
  | { readonly invalid: readonly string[] };

function placeholderName(token: string): string | null {
  return Object.hasOwn(TWIN_PLACEHOLDERS, token) ? token.slice(1, -1) : null;
}

function fits(token: string, value: unknown): boolean {
  const grammar = (TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>)[token];
  return typeof value === "string" && grammar !== undefined && grammar.test(value);
}

/** Fill a template in. It reports what is missing or invalid; it never throws. */
export function renderTwin(twin: CliTwin, params: TwinParams): RenderedTwin {
  // No template renders to no command, never to a bare `crewhaus`.
  if (!Array.isArray(twin?.argv)) return { invalid: ["twin"] };
  const argv: string[] = [];
  const missing: string[] = [];
  const invalid: string[] = [];
  for (const token of twin.argv) {
    const name = placeholderName(token);
    if (name === null) {
      argv.push(token);
    } else if (!Object.hasOwn(params ?? {}, name) || params[name] === undefined) {
      missing.push(name);
    } else if (fits(token, params[name])) {
      argv.push(params[name] as string);
    } else {
      invalid.push(name);
    }
  }
  if (missing.length > 0) return { missing };
  if (invalid.length > 0) return { invalid };
  return { argv };
}

/**
 * Map a command line, as the CLI sees it after `crewhaus`, back to the params.
 * Positionals match in order; flag pairs match in any order. An unknown or
 * repeated flag, a wrong count or a value that does not fit answers `null`.
 */
export function parseTwin(twin: CliTwin, argv: readonly string[]): { params: TwinParams } | null {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const alone = new Set<string>();
  if (!Array.isArray(twin?.argv)) return null;
  const template: readonly string[] = twin.argv;
  for (let i = 0; i < template.length; i++) {
    const token = template[i] as string;
    const next = template[i + 1];
    if (token.startsWith("--") && (next === undefined || next.startsWith("--"))) {
      alone.add(token);
    } else if (token.startsWith("--")) {
      flags.set(token, next as string);
      i++;
    } else {
      positionals.push(token);
    }
  }

  const params: Record<string, string> = {};
  const seen = new Set<string>();
  let position = 0;
  const take = (token: string, value: string): boolean => {
    const name = placeholderName(token);
    if (name === null) return token === value;
    if (!fits(token, value)) return false;
    params[name] = value;
    return true;
  };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (typeof value !== "string") return null;
    if (value.startsWith("--")) {
      if (seen.has(value)) return null;
      seen.add(value);
      if (alone.has(value)) continue;
      const token = flags.get(value);
      if (token === undefined) return null;
      i++;
      const flagValue = argv[i];
      if (typeof flagValue !== "string" || !take(token, flagValue)) return null;
    } else {
      const token = positionals[position++];
      if (token === undefined || !take(token, value)) return null;
    }
  }
  if (position !== positionals.length || seen.size !== flags.size + alone.size) return null;
  return { params };
}
