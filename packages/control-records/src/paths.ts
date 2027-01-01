/**
 * Where control records live, so no caller spells a path. Every primitive takes a
 * containment root plus record paths relative to it, so the same code serves a
 * harness, a session root and the Hangar root.
 */
import { join } from "node:path";
import type { MachineName } from "@crewhaus/control-contract";

/** A segment directory, or one file that never rolls. Relative to the root. */
export type RecordsAt = { readonly dir: string } | { readonly file: string };

/** What the cursor functions read: a ledger satisfies it. */
export type RecordSource = {
  readonly root: string;
  readonly records: RecordsAt;
};

/**
 * A log of control facts. `machine` is set only for an object on a
 * control-contract machine; an attention overlay has none and gets no transition
 * check. A record's lifecycle fields are its top-level `id` and `state`.
 */
export type Ledger = RecordSource & {
  /** The lock file that orders fold-then-append sequences, relative to the root. */
  readonly lock: string;
  /** The directory that holds this ledger's claims, relative to the root. */
  readonly claims: string;
  readonly machine?: MachineName;
};

export type ControlPaths = {
  /** The containment root: the harness directory, as given. */
  readonly root: string;
  readonly controlDir: string;
  readonly lockFile: string;
  readonly claimsDir: string;
  readonly digestKeyFile: string;
  /**
   * The key that names dedupe claims (a work source opened, a delivery applied), which hold
   * no person's data, and a local person's vote on a protected deployment, by a digest of
   * their user name. No erasure replaces it, so a claim or a vote made before one still holds
   * after.
   */
  readonly dedupeKeyFile: string;
  readonly mutatingLeaseFile: string;
  readonly operatorFile: string;
  readonly approversFile: string;
  /** The deployment records: compile's `prepared` rows and activation's moves. */
  readonly deploymentsFile: string;
  /** The rehearsals of its builds: one row per move, no text, path or name. */
  readonly rehearsalsFile: string;
  /** What each rehearsal showed, one directory per rehearsal: masked, capped previews. */
  readonly rehearsalsDir: string;
  /** The harness's portable identity, `{v, id, slug?, createdAt}`. */
  readonly harnessIdentityFile: string;
  /**
   * When a daemon last said it was alive: beside the control token in the run
   * directory, outside `control/`.
   */
  readonly heartbeatFile: string;
  /** The standing rules: one row per change to a narrow, expiring allow. */
  readonly standingRulesFile: string;
  /** The `dec_` decisions that are not tool approvals, in size segments. */
  readonly decisionsDir: string;
  /** The run ledger, in size segments. */
  readonly runsDir: string;
  /**
   * A queued run's input and subject, one `0600` file per run, kept until the
   * process that runs it has read it, or the run is cancelled.
   */
  readonly inputsDir: string;
  /** The key a run's subject is digested under (`subjectRefOf`), beside the digest key. */
  readonly subjectKeyFile: string;
  /** The owner's delegation rules: one row per change to a rule. */
  readonly delegationsFile: string;
  /** What each delegation rule did and why, in size segments, never compacted. */
  readonly delegationLogDir: string;
  /** The budget periods: one ledger directory per period, and the closed-period summaries. */
  readonly budgetDir: string;
  /** The budget's own lock: a reservation never waits on the shared control lock. */
  readonly budgetLockFile: string;
  /** Written when a period's cap is used up; intake reads it. */
  readonly budgetStateFile: string;
  /** Which knowledge each run used, in size segments: ids and digests, never text. */
  readonly knowledgeUsageDir: string;
  /** When a declared memory backend fell back, one line per part of it. */
  readonly knowledgeBackendsFile: string;
  /** What was erased from the knowledge stores, in size segments: counts, never content. */
  readonly knowledgeErasuresDir: string;
  /** What people did about inbox items, in size segments: content-free. */
  readonly attentionDir: string;
  /** The harness-local people records: which conversations used a profile, and the inbox. */
  readonly peopleDir: string;
  /** One content-free row per conversation's first use of a profile, and per grant revision. */
  readonly peopleTouchedFile: string;
  /** Suggestions sealed to a person, one directory per grant. */
  readonly peopleInboxDir: string;
};

/**
 * The control directory's fixed names, relative to the harness directory. Pure:
 * it touches no file. Each store adds its own name when it arrives.
 *
 * First consumers: the run ledger and the receipts.
 */
export function controlPaths(harnessDir: string): ControlPaths {
  const runDir = join(".crewhaus", "run");
  const controlDir = join(runDir, "control");
  const knowledgeDir = join(runDir, "knowledge");
  return {
    root: harnessDir,
    controlDir,
    lockFile: join(controlDir, "lock"),
    claimsDir: join(controlDir, "claims"),
    digestKeyFile: join(controlDir, "keys", "digest.key"),
    dedupeKeyFile: join(controlDir, "keys", "dedupe.key"),
    mutatingLeaseFile: join(controlDir, "leases", "mutating.json"),
    operatorFile: join(controlDir, "operator.json"),
    approversFile: join(controlDir, "approvers.json"),
    deploymentsFile: join(controlDir, "deployments.jsonl"),
    rehearsalsFile: join(controlDir, "rehearsals.jsonl"),
    rehearsalsDir: join(runDir, "rehearsals"),
    harnessIdentityFile: join(controlDir, "harness.json"),
    heartbeatFile: join(runDir, "control-heartbeat.json"),
    standingRulesFile: join(controlDir, "standing-rules.jsonl"),
    decisionsDir: join(controlDir, "decisions"),
    runsDir: join(controlDir, "runs"),
    inputsDir: join(controlDir, "inputs"),
    subjectKeyFile: join(controlDir, "keys", "subject.key"),
    delegationsFile: join(controlDir, "delegations.jsonl"),
    delegationLogDir: join(controlDir, "delegation-log"),
    budgetDir: join(controlDir, "budget"),
    budgetLockFile: join(controlDir, "budget", "lock"),
    budgetStateFile: join(controlDir, "budget-state.json"),
    knowledgeUsageDir: join(knowledgeDir, "usage"),
    knowledgeBackendsFile: join(knowledgeDir, "backends.jsonl"),
    knowledgeErasuresDir: join(knowledgeDir, "erasures"),
    attentionDir: join(controlDir, "attention"),
    peopleDir: join(controlDir, "people"),
    peopleTouchedFile: join(controlDir, "people", "touched.jsonl"),
    peopleInboxDir: join(controlDir, "people", "inbox"),
  };
}

/**
 * A ledger in a harness, on the shared lock and claims. `records` is relative to the
 * harness directory, like every record path, so it takes a name from `controlPaths`.
 *
 * First consumers: the run ledger and the receipts.
 */
export function harnessLedger(
  harnessDir: string,
  records: RecordsAt,
  options: { readonly machine?: MachineName } = {},
): Ledger {
  const paths = controlPaths(harnessDir);
  return {
    root: harnessDir,
    records,
    lock: paths.lockFile,
    claims: paths.claimsDir,
    ...(options.machine !== undefined ? { machine: options.machine } : {}),
  };
}

/**
 * What people did about a harness's inbox items (assigned, put off, set aside, decided),
 * one line each: ids, closed codes and times. It is on no machine: a line its item's
 * lifecycle does not allow stays, is counted and is never applied.
 *
 * First consumers: the inbox's fold, its writers and the harness's event stream.
 */
export function attentionActionsLedger(harnessDir: string): Ledger {
  return harnessLedger(harnessDir, { dir: controlPaths(harnessDir).attentionDir });
}

/**
 * The run ledger of the harness at `root`, on the `run` machine.
 *
 * First consumers: the managed daemon's run rows and its queued-run follower.
 */
export function runsLedger(root: string): Ledger {
  return harnessLedger(root, { dir: controlPaths(root).runsDir }, { machine: "run" });
}

/**
 * A harness's command receipts, on the `command` machine: what both heads and every test
 * read receipts through.
 *
 * First consumers: the control service's commands, and a setup's cleanup, which reads whose
 * receipts a harness holds.
 */
export function commandsLedgerOf(harnessDir: string): Ledger {
  return harnessLedger(
    harnessDir,
    { dir: join(controlPaths(harnessDir).controlDir, "commands") },
    { machine: "command" },
  );
}
