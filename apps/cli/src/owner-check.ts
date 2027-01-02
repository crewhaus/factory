/**
 * Whether the local user may make a change only a harness's owner makes (a
 * protected criterion loosened, a lineage re-anchored over one), decided the way
 * a change to what the harness's settings file allows is decided:
 *
 *  - a command started by an agent's tool (`CREWHAUS_AGENT_TOOL` set and
 *    non-empty): refused before anything is read, because a person makes this
 *    change;
 *  - a command Home runs as a job, or in a run started as its own process for the
 *    API or `crewhaus runs` (`CREWHAUS_HOME_JOB` set and non-empty): refused the
 *    same way, because the person who asked is not the local user it runs as, unless Home set
 *    `CREWHAUS_HOME_JOB_OWNER` to `"1"`, as it does only for a job whose owner's
 *    part it decided before queueing it;
 *  - such a job, where the command says which kind of job it may be (`jobKind`), under the
 *    lease Home holds on this harness for a job of that kind: allowed, because the lease
 *    records that Home decided the owner's part of it ({@link homeDecidedOwner}).
 *    No list and no local user is asked, and no principal is named: the job's receipt
 *    holds who asked;
 *  - the harness is governed by the nearest approver projection
 *    (`.crewhaus/run/control/approvers.json`) in its directory or any
 *    directory above it, links resolved, so a directory inside a governed
 *    harness is governed by it;
 *  - no projection there or above: Home's own records decide, as
 *    {@link homeOwnerCheck} reads them. Its owner is the owner, a Home that knows
 *    nobody belongs to its local user, and records that cannot be read refuse;
 *  - a projection that cannot be read, or that does not name the Home that
 *    wrote it: refused until `crewhaus access sync` rewrites it;
 *  - otherwise: allowed only for the owner of the harness that projection
 *    belongs to, as the access records of the Home that wrote it link the
 *    local user, and `principal` names them for the record.
 *
 * Whether a person started the command at all is {@link notAPerson}'s answer. For a verb that
 * always acts as one, the dispatch asks it once, before the verb runs (`startRefusal` in
 * `./verb-starters`); the checks here ask it too, for the verbs that decide by what they read.
 */
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  type LocalIdentity,
  loadAccessSnapshot,
  localActorOf,
  localPrincipalOf,
} from "@crewhaus/access-control";
import { type ApproverRead, readApproverProjection } from "@crewhaus/control-records";
import {
  type ControlService,
  currentLocalIdentity,
  homeOwnership,
} from "@crewhaus/control-service";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import {
  HOME_JOB_COMMAND_ENV,
  HOME_JOB_ENV,
  HOME_JOB_OWNER_ENV,
} from "@crewhaus/harness-supervisor/job-kinds";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { directControl } from "./daemon-cmd";
import { homeLeaseOf } from "./mutating-lease";

export type OwnerCheck =
  | { readonly ok: true; readonly principal?: string }
  | { readonly ok: false; readonly reason: string };

/** What the owner check decides through; each defaults to this process's own. */
export type OwnerCheckDeps = {
  /** The decision service; defaults to this terminal's, under `env`'s Hangar root. */
  readonly control?: Pick<ControlService, "decisions">;
  /** The local user; defaults to this process's OS user. */
  readonly identity?: LocalIdentity;
  /**
   * The kind of job this command is when Home runs it for the owner (`judge calibrate`).
   * Absent: no job of Home's carries the owner's part here.
   */
  readonly jobKind?: string;
};

/** Why a local user who is not the harness's owner is refused. */
export const NOT_THE_OWNER =
  "the local user is not this harness's owner in the Home that manages it";

/** Why a projection that does not name the Home that wrote it is refused. */
export const UNNAMED_HOME =
  "this harness's list of who may approve does not say which Home wrote it; rewrite it with `crewhaus access sync`";

/** Why a command an agent's tool or a job of Home's started is not the owner's own. */
export function notAPerson(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const agentTool = env[AGENT_TOOL_ENV];
  if (agentTool !== undefined && agentTool !== "") {
    return "this command was started by an agent's tool; a person makes this change";
  }
  const homeJob = env[HOME_JOB_ENV];
  if (homeJob !== undefined && homeJob !== "" && env[HOME_JOB_OWNER_ENV] !== "1") {
    return "this command was run by Home for someone it did not decide is the owner; the owner makes this change";
  }
  return undefined;
}

/**
 * Whether this command is a job of Home's that carries the owner's part on the harness in
 * `harnessDir`: Home told it so, and the lease Home holds there now ({@link homeLeaseOf})
 * records the same, for a job of the kind the command names and for the very receipt it
 * carries out. What the command is told alone gives nothing, and neither does a command an
 * agent's tool started.
 */
function homeDecidedOwner(
  harnessDir: string,
  env: Readonly<Record<string, string | undefined>>,
  jobKind: string | undefined,
): boolean {
  if (jobKind === undefined) return false;
  if ((env[AGENT_TOOL_ENV] ?? "") !== "" || (env[HOME_JOB_ENV] ?? "") === "") return false;
  if (env[HOME_JOB_OWNER_ENV] !== "1") return false;
  const lease = homeLeaseOf(harnessDir, env);
  return (
    lease?.owner === true &&
    lease.kind === jobKind &&
    lease.cmd !== undefined &&
    lease.cmd === env[HOME_JOB_COMMAND_ENV]
  );
}

/** Why a local user who does not own this Home is refused. */
export const NOT_THE_HOME_OWNER = "only this Home's owner can do this";

/**
 * Whether the local user owns this Home, for a change that is Home's and not one harness's
 * (the model it may ask) or that no harness exists for yet (the settings a new one starts
 * with). A Home with no owner recorded belongs to its local user, unless its records name
 * them as a member; access records that cannot be read give nobody the owner's part.
 * `principal` is who the records say the local user is, whatever the answer.
 */
export function homeOwnerCheck(
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: Pick<OwnerCheckDeps, "identity"> = {},
): OwnerCheck & { readonly principal?: string } {
  let snapshot: ReturnType<typeof loadAccessSnapshot>;
  try {
    snapshot = loadAccessSnapshot(resolveHangarRoot(env));
  } catch (err) {
    return {
      ok: false,
      reason: `this Home's access records cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (snapshot.state !== "present" && snapshot.state !== "absent") {
    return { ok: false, reason: "this Home's access records cannot be read" };
  }
  const principal =
    snapshot.state === "present"
      ? localPrincipalOf(snapshot.snapshot, localActorOf(deps.identity ?? currentLocalIdentity()))
      : undefined;
  const who = principal !== undefined ? { principal } : {};
  const reason = notAPerson(env);
  if (reason !== undefined) return { ok: false, reason, ...who };
  return homeOwnership(snapshot, principal) === "owner"
    ? { ok: true, ...who }
    : { ok: false, reason: NOT_THE_HOME_OWNER, ...who };
}

/** Why a local user who is not the harness's owner may not change what it may do. */
export const NOT_THE_SPEC_OWNER = "Only this harness's owner can change that.";

/**
 * Whether the local user may make a change to a harness that is its owner's: what its spec
 * lets it do or spend, or removing what a setup made for it. An approver list that governs
 * the folder decides, as {@link ownerCheck} does. With none, the Home's own records do, as
 * {@link homeOwnerCheck} does: a harness nobody listed yet is no less its owner's. Records
 * that cannot be read refuse. `principal` is who the deciding records say the local user
 * is, whatever the answer, so what is recorded of a change names the person it was judged as.
 *
 * First consumers: `crewhaus spec set|unset|replace`.
 */
export function specOwnerCheck(
  harnessDir: string,
  deps: OwnerCheckDeps & { readonly env?: Readonly<Record<string, string | undefined>> } = {},
): OwnerCheck & { readonly principal?: string } {
  const env = deps.env ?? process.env;
  if (homeDecidedOwner(harnessDir, env, deps.jobKind)) return { ok: true };
  const identity = deps.identity ?? currentLocalIdentity();
  const governing = governingProjection(harnessDir, readApproverProjection);
  if (governing === undefined) {
    const home = homeOwnerCheck(env, { identity });
    return home.ok || home.reason !== NOT_THE_HOME_OWNER
      ? home
      : { ...home, reason: NOT_THE_SPEC_OWNER };
  }
  const { dir, read } = governing;
  const control = deps.control ?? directControl({ env, identity });
  const owner = ownerCheck(dir, () => read, env, { identity, control });
  if (owner.ok) return owner;
  const { principal } = control.decisions.principalOf({ kind: "local", identity }, dir);
  return {
    ok: false,
    reason: owner.reason === NOT_THE_OWNER ? NOT_THE_SPEC_OWNER : owner.reason,
    ...(principal !== undefined ? { principal } : {}),
  };
}

/**
 * Whether the local user is the harness's owner, by the rules above. `principal` is who the
 * deciding records say they are, when they say it.
 *
 * First consumers: every owner's move on the command line but the spec's own, which asks
 * {@link specOwnerCheck} for its words.
 */
export function ownerCheck(
  harnessDir: string,
  reader: (harnessDir: string) => ApproverRead = readApproverProjection,
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: OwnerCheckDeps = {},
): OwnerCheck {
  if (homeDecidedOwner(harnessDir, env, deps.jobKind)) return { ok: true };
  const refused = notAPerson(env);
  if (refused !== undefined) return { ok: false, reason: refused };
  const governing = governingProjection(harnessDir, reader);
  const identity = deps.identity ?? currentLocalIdentity();
  if (governing === undefined) {
    const home = homeOwnerCheck(env, { identity });
    if (home.ok) return home;
    const { reason } = home;
    return { ok: false, reason: reason === NOT_THE_HOME_OWNER ? NOT_THE_OWNER : reason };
  }
  const { dir, read } = governing;
  if (read.state === "unreadable") {
    return {
      ok: false,
      reason: `this harness's list of who may approve cannot be read (${read.reason}); rewrite it with \`crewhaus access sync\``,
    };
  }
  if (read.projection.accessRoot === undefined) return { ok: false, reason: UNNAMED_HOME };
  const control = deps.control ?? directControl({ env, identity });
  const actor = { kind: "local" as const, identity };
  if (!control.decisions.mayManageRules(dir, actor)) {
    return { ok: false, reason: NOT_THE_OWNER };
  }
  const { principal } = control.decisions.principalOf(actor, dir);
  return principal !== undefined ? { ok: true, principal } : { ok: true };
}

/**
 * The nearest directory, from `harnessDir` (links resolved) up to the filesystem
 * root, that holds an approver projection, with what `reader` read there;
 * `undefined` when none does.
 */
function governingProjection(
  harnessDir: string,
  reader: (harnessDir: string) => ApproverRead,
): { readonly dir: string; readonly read: Exclude<ApproverRead, { state: "absent" }> } | undefined {
  let dir = resolve(harnessDir);
  try {
    dir = realpathSync(dir);
  } catch {
    // A directory that does not exist yet is walked as written.
  }
  for (;;) {
    const read = reader(dir);
    if (read.state !== "absent") return { dir, read };
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
