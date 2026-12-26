/**
 * Liveness verification and adoption.
 *
 * A manager restart must not orphan a running daemon, must not lose a byte
 * of its output, and must not be fooled by a recycled pid. Three independent
 * facts have to agree before a runfile is believed:
 *
 *   1. the pid exists;
 *   2. the OS process start time matches the one recorded at spawn (within
 *      the tolerance the coarsest platform probe forces on us);
 *   3. the OS command line still contains the recorded argv, in order.
 *
 * Any one of them failing makes the runfile STALE — and a stale runfile is
 * harmless: it is cleared, its run is closed in the ledger as interrupted,
 * and the last log tail is attached so the operator sees why the daemon is
 * gone rather than an empty panel. A runfile restored from a `state backup`
 * fails (2) by construction, which is exactly the intended behaviour.
 *
 * When the runfile IS live, adoption hands back a pump positioned at the
 * recorded cursor and reconciled against the durable events file, so the
 * resumed tail is byte-exact: nothing between the cursor and EOF is skipped,
 * and nothing already persisted is emitted twice.
 */
import { existsSync } from "node:fs";
import { type ProcessOps, argvMatchesCommandLine, startTimesMatch } from "./process-ops";
import {
  RUN_LEDGER_READ_MAX_BYTES,
  clearRunfile,
  patchRunLedger,
  readRunLedgerView,
  readRunfile,
  runCursorPath,
  runEventsPath,
  runLogPath,
  runPumpLockPath,
} from "./runfiles";
import { type Scrubber, noopScrubber } from "./scrub";
import { type LogPump, createLogPump, readLogTail } from "./trace-pump";
import { type DaemonRunfile, START_TIME_TOLERANCE_MS } from "./types";

export type LivenessFailure =
  | "no-runfile"
  | "pid-dead"
  | "start-time-mismatch"
  | "argv-mismatch"
  | "plan-mismatch";

export type LivenessVerdict = {
  readonly live: boolean;
  readonly reason?: LivenessFailure;
  /** The start time the OS reports now, when it could be read. */
  readonly observedStartTimeMs?: number;
  /** The command line the OS reports now, when it could be read. */
  readonly observedCommandLine?: string;
  /** False when a check could not be performed (no start-time or command-line
   *  probe on this platform). The verdict then errs toward LIVE: refusing to
   *  start a second daemon is safer than running two. */
  readonly verified: boolean;
};

export type VerifyOptions = {
  readonly toleranceMs?: number;
  /** The fingerprint of the plan the caller would spawn. When given, a
   *  runfile for a DIFFERENT command reads as stale — that is how a manager
   *  notices the running daemon is not the one the current spec produces. */
  readonly expectedFingerprint?: string;
  /** The argv the runfile's fingerprint was built from, when the caller has
   *  it; enables the command-line check against the live process. */
  readonly expectedArgv?: readonly string[];
  /**
   * The run ledger's row for this run could not be read (it is older than the part of
   * the ledger one read takes): its argv is unknown, so a live verdict is unverified.
   */
  readonly ledgerRowUnread?: boolean;
};

/** Verify one runfile against the running system. Pure with respect to the
 *  filesystem — everything comes from the injected {@link ProcessOps}. */
export function verifyRunfile(
  runfile: DaemonRunfile | undefined,
  ops: ProcessOps,
  options: VerifyOptions = {},
): LivenessVerdict {
  if (runfile === undefined) return { live: false, reason: "no-runfile", verified: true };
  if (
    options.expectedFingerprint !== undefined &&
    options.expectedFingerprint !== runfile.argvFingerprint
  ) {
    return { live: false, reason: "plan-mismatch", verified: true };
  }
  const aliveness = ops.isAlive(runfile.pid);
  if (aliveness === false) {
    return { live: false, reason: "pid-dead", verified: true };
  }
  // `undefined` is not a death. The probe did not answer — on Windows that is
  // powershell failing to start in time — and reporting `pid-dead` with
  // `verified: true` on that basis is a confident claim about something we did
  // not observe. Fall through as live-but-unverified, exactly as the start-time
  // check below already does when the platform will not say.
  let verified = aliveness === true;
  const observedStart = ops.startTimeMs(runfile.pid);
  if (observedStart === undefined) {
    // The platform would not say. The pid exists, so we must not declare it
    // dead — but we say so, and the caller can surface "unverified".
    verified = false;
  } else if (
    !startTimesMatch(
      observedStart,
      runfile.pidStartTimeMs,
      options.toleranceMs ?? START_TIME_TOLERANCE_MS,
    )
  ) {
    return {
      live: false,
      reason: "start-time-mismatch",
      observedStartTimeMs: observedStart,
      verified: true,
    };
  }
  const commandLine = ops.commandLine(runfile.pid);
  if (options.expectedArgv === undefined && options.ledgerRowUnread === true) verified = false;
  if (options.expectedArgv !== undefined) {
    if (commandLine === undefined) {
      verified = false;
    } else if (!argvMatchesCommandLine(commandLine, options.expectedArgv)) {
      return {
        live: false,
        reason: "argv-mismatch",
        ...(observedStart !== undefined ? { observedStartTimeMs: observedStart } : {}),
        observedCommandLine: commandLine,
        verified: true,
      };
    }
  }
  return {
    live: true,
    ...(observedStart !== undefined ? { observedStartTimeMs: observedStart } : {}),
    ...(commandLine !== undefined ? { observedCommandLine: commandLine } : {}),
    verified,
  };
}

/**
 * The argv the run ledger records for a run, and whether its row could not be read: a
 * ledger larger than one read takes holds rows older than the read, and a run whose row is
 * among them has an argv nobody can check here.
 */
function ledgerArgvOf(
  harnessDir: string,
  runId: string,
  maxBytes: number | undefined,
): { readonly argv?: readonly string[]; readonly unread: boolean } {
  const view = readRunLedgerView(harnessDir, maxBytes ?? RUN_LEDGER_READ_MAX_BYTES);
  // A row in view without its command line (a later partial row) leaves the line unread
  // when the read was capped: the row that names it may sit before the window.
  const row = view.entries.find((e) => e.runId === runId);
  if (row?.argv !== undefined) return { argv: row.argv, unread: false };
  return { unread: view.truncated };
}

export type RunfileObservation =
  | { readonly state: "none" }
  | { readonly state: "live"; readonly runfile: DaemonRunfile; readonly verdict: LivenessVerdict }
  | { readonly state: "stale"; readonly runfile: DaemonRunfile; readonly reason: LivenessFailure };

/**
 * What a runfile says right now, judged exactly as {@link adoptRunning} judges it (the
 * pid, its start time and the ledger's argv), for a reader: it never clears a runfile,
 * patches the run ledger, opens a log pump or reconciles one. A stale runfile is reported
 * and left where it is, for the next adoption to clear.
 *
 * First consumers: Home's read routes (`/proc`, `/runs/:runId`, `/control/status`,
 * `/schedulers`) and reboot recovery's verdict.
 */
export function observeRunfile(
  harnessDir: string,
  ops: ProcessOps,
  options: { readonly toleranceMs?: number; readonly ledgerReadMaxBytes?: number } = {},
): RunfileObservation {
  const runfile = readRunfile(harnessDir);
  if (runfile === undefined) return { state: "none" };
  const ledger = ledgerArgvOf(harnessDir, runfile.runId, options.ledgerReadMaxBytes);
  const verdict = verifyRunfile(runfile, ops, {
    ...(options.toleranceMs !== undefined ? { toleranceMs: options.toleranceMs } : {}),
    ...(ledger.argv !== undefined ? { expectedArgv: ledger.argv } : {}),
    ...(ledger.unread ? { ledgerRowUnread: true } : {}),
  });
  return verdict.live
    ? { state: "live", runfile, verdict }
    : { state: "stale", runfile, reason: verdict.reason ?? "pid-dead" };
}

export type AdoptionResult =
  | { readonly status: "none" }
  | {
      readonly status: "adopted";
      readonly runfile: DaemonRunfile;
      readonly verdict: LivenessVerdict;
      /** Positioned at the recorded cursor and reconciled. */
      readonly pump: LogPump;
      readonly logFile: string;
    }
  | {
      readonly status: "lost";
      readonly runfile: DaemonRunfile;
      readonly reason: LivenessFailure;
      /** Last lines of the dead run's log, scrubbed — the forensics an
       *  operator opens the manager to find. */
      readonly tail: readonly string[];
      readonly logFile: string;
    };

export type AdoptOptions = {
  readonly ops: ProcessOps;
  /** Applied to everything the pump and the tail emit. */
  readonly scrub?: Scrubber;
  readonly now?: () => number;
  readonly toleranceMs?: number;
  readonly expectedFingerprint?: string;
  readonly expectedArgv?: readonly string[];
  /** Remove the runfile and close the ledger entry when the runfile is
   *  stale. Default true: leaving it behind would block the next start. */
  readonly clearStale?: boolean;
  /** How much of the run ledger is read for the run's argv; default {@link RUN_LEDGER_READ_MAX_BYTES}. */
  readonly ledgerReadMaxBytes?: number;
};

/**
 * Reconcile `<harness>/.crewhaus/run/daemon.json` against reality.
 *
 * On success the returned pump resumes the log tail from the recorded byte
 * offset. `reconcile()` has already run, so the durable events file is
 * trimmed back to what the cursor accounts for — events written by the
 * previous manager after its last cursor write are re-derived from the log
 * instead of being duplicated. It trims only when the pump took the run's
 * lease: a previous manager that is still alive keeps it, and the returned
 * pump waits (`held: false`) until it is free.
 */
export function adoptRunning(harnessDir: string, options: AdoptOptions): AdoptionResult {
  const runfile = readRunfile(harnessDir);
  if (runfile === undefined) return { status: "none" };
  const scrub = options.scrub ?? noopScrubber;
  // The runfile stores a fingerprint, not the argv — but the ledger entry
  // for the same runId stores the argv verbatim, so the command-line check
  // against the live process needs no cooperation from the caller.
  // A run whose ledger row is older than the read is live but unverified.
  const ledger =
    options.expectedArgv !== undefined
      ? { argv: options.expectedArgv, unread: false }
      : ledgerArgvOf(harnessDir, runfile.runId, options.ledgerReadMaxBytes);
  const verdict = verifyRunfile(runfile, options.ops, {
    ...(options.toleranceMs !== undefined ? { toleranceMs: options.toleranceMs } : {}),
    ...(options.expectedFingerprint !== undefined
      ? { expectedFingerprint: options.expectedFingerprint }
      : {}),
    ...(ledger.argv !== undefined ? { expectedArgv: ledger.argv } : {}),
    ...(ledger.unread ? { ledgerRowUnread: true } : {}),
  });
  const logFile = runLogPath(harnessDir, runfile.runId);

  if (!verdict.live) {
    const reason = verdict.reason ?? "pid-dead";
    const tail = existsSync(logFile) ? readLogTail(logFile, scrub) : [];
    if (options.clearStale !== false) {
      clearRunfile(harnessDir);
      try {
        patchRunLedger(harnessDir, {
          runId: runfile.runId,
          endedAt: new Date((options.now ?? Date.now)()).toISOString(),
          failureClass: "interrupted",
        });
      } catch {
        // A ledger that can't be written costs the record of its end: the run is over all the same.
      }
    }
    return { status: "lost", runfile, reason, tail, logFile };
  }

  const pump = createLogPump({
    logFile,
    eventsFile: runEventsPath(harnessDir, runfile.runId),
    cursorFile: runCursorPath(harnessDir, runfile.runId),
    lockFile: runPumpLockPath(harnessDir, runfile.runId),
    root: harnessDir,
    probe: options.ops,
    scrub,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  // Under the lease only: a live original pump keeps it, and its file is not cut.
  pump.reconcile();
  return { status: "adopted", runfile, verdict, pump, logFile };
}
