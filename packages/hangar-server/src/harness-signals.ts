/**
 * What Home's notifications ask of each harness on a tick: its process, its eval gate, its
 * incidents, its dreams, its recent exits, its budget and the variables its spec names. Cheap
 * by construction: the folds the Library row already does, plus the supervisor's newest run
 * rows. No transcript is opened and no preflight is run. A failed credential probe is its
 * cheap half (a spec `$VAR` the merged env does not hold), because a fleet-wide preflight on
 * every tick would be the most expensive thing Home does.
 *
 * Each kind is asked for by itself. One whose files are there and cannot be read says so in
 * `unread`, and keeps neither the harness's other kinds nor another harness's from anyone:
 * nothing Home could not read says that a condition is over. Reads only.
 */
import { constants, accessSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { folderReadable } from "@crewhaus/attention";
import {
  type HarnessSignal,
  type NotificationKind,
  STATE_KEYED_KINDS,
} from "@crewhaus/attention/notifications";
import { controlPaths } from "@crewhaus/control-records";
import { BASELINES_FILENAME, INDEX_FILENAME } from "@crewhaus/eval-report";
import { countOpenIncidents } from "@crewhaus/harness-inventory";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { pendingApprovalsOf } from "./approvals";
import { budgetUsedRatio } from "./budget";
import { evalHealth, evalHealthyFlag } from "./evals";
import { cadenceToMs, dreamOverdue } from "./health";
import { runsView } from "./runs";
import { declaredCadences, dreamStates } from "./schedulers";
import { readSpecFile } from "./spec-read";
import { specView } from "./spec-view";

/** How many of a harness's newest runs are looked at for an exit. */
const RECENT_RUNS = 20;

/** The kinds only a harness's spec can answer: which evals, which cadence, which budget. */
const SPEC_KINDS: readonly NotificationKind[] = [
  "eval-gate-failed",
  "dream-overdue",
  "budget-80",
  "credential-probe-failed",
];

/** Whether something is at `path` and cannot be read, or in the folders below it, `levels` down. */
function shut(path: string, levels = 0): boolean {
  try {
    const folder = statSync(path).isDirectory();
    accessSync(path, folder ? constants.R_OK | constants.X_OK : constants.R_OK);
    return folder && levels > 0
      ? readdirSync(path).some((name) => shut(join(path, name), levels - 1))
      : false;
  } catch (err) {
    return (err as { code?: unknown }).code !== "ENOENT";
  }
}

export type HarnessSignalsDeps = {
  /** The manager's environment, which a harness's own env files are merged over. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  /** The state of the process Home supervises for a harness, when it does. */
  readonly procStateOf: (dir: string) => string | null;
  readonly onWarn: (message: string) => void;
};

/** A reader of every harness's signals, which says once for as long as it lasts what it cannot read. */
export function createHarnessSignals(
  deps: HarnessSignalsDeps,
): (entries: readonly HangarHarnessEntry[]) => readonly HarnessSignal[] {
  const said = new Map<string, string>();

  const signalOf = (entry: HangarHarnessEntry): HarnessSignal => {
    const { dir, id } = entry;
    const unread = new Set<NotificationKind>();
    const problems: string[] = [];
    /** What `read` answers; when it cannot, `otherwise`, and these kinds are not known. */
    const ask = <T>(kinds: readonly NotificationKind[], read: () => T, otherwise: T): T => {
      if (kinds.some((kind) => unread.has(kind))) return otherwise;
      try {
        return read();
      } catch (err) {
        for (const kind of kinds) unread.add(kind);
        problems.push(err instanceof Error ? err.message : String(err));
        return otherwise;
      }
    };
    const unknown = (kinds: Iterable<NotificationKind>, what: string): void => {
      for (const kind of kinds) unread.add(kind);
      problems.push(what);
    };

    const procState = ask(["crash-looping"], () => deps.procStateOf(dir), null);
    const away = entry.missingSince !== null || !folderReadable(dir);
    if (away) unknown(STATE_KEYED_KINDS, "its folder is away or cannot be opened");
    const view = away ? undefined : ask(SPEC_KINDS, () => specView(dir, deps.env), undefined);
    if (view?.specUnreadable === true) unknown(SPEC_KINDS, "its spec is missing or unreadable");
    const records = join(dir, ".crewhaus");
    const evals = join(records, "evals");
    const files: ReadonlyArray<readonly [NotificationKind, boolean]> = away
      ? []
      : [
          ["incident-opened", shut(join(records, "incidents"))],
          [
            "eval-gate-failed",
            // The folder first: Windows calls a file below one it cannot open missing.
            [evals, join(evals, INDEX_FILENAME), join(evals, BASELINES_FILENAME)].some((at) =>
              shut(at),
            ),
          ],
          ["dream-overdue", shut(join(records, "dream"), 2)],
          ["budget-80", shut(join(dir, controlPaths(dir).budgetDir), 2)],
        ];
    for (const [kind, isShut] of files) {
      if (isShut) unknown([kind], `the records for ${kind} cannot be opened`);
    }

    const specName = view?.specName ?? entry.specName;
    const yamlText = away ? "" : (readSpecFile(join(dir, "crewhaus.yaml")) ?? "");
    const signal: HarnessSignal = {
      harnessId: id,
      specName,
      groups: entry.groups,
      // An unreadable count raises nothing: the signal's count is a number.
      pendingApprovals: away ? 0 : ask([], () => pendingApprovalsOf(dir) ?? 0, 0),
      procState,
      evalHealthy: ask(
        ["eval-gate-failed"],
        () => evalHealthyFlag(evalHealth(evals, specName)),
        null,
      ),
      openIncidents: ask(["incident-opened"], () => countOpenIncidents(dir), 0),
      overdueDreams: ask(
        ["dream-overdue"],
        () => {
          const cadence = cadenceToMs(declaredCadences(yamlText).dream ?? null);
          return dreamStates(dir)
            .map((row) => ({
              specName: row.specName,
              ...dreamOverdue(
                cadence,
                (row.state ?? null) as { lastRunAt?: unknown; lastOutcome?: unknown } | null,
                deps.now(),
              ),
            }))
            .filter((d) => d.neverRan || (d.windows !== null && d.windows > 2))
            .map((d) => d.specName);
        },
        [],
      ),
      recentExits: away
        ? []
        : ask(
            [],
            () =>
              runsView(dir, RECENT_RUNS)
                .runs.filter((r) => typeof r.exitCode === "number")
                .map((r) => ({
                  runId: r.runId,
                  exitCode: r.exitCode as number,
                  // The harness writes its ledger, so a time there is one only when it is text.
                  endedAt: typeof r.endedAt === "string" ? r.endedAt : null,
                })),
            [],
          ),
      budgetUsedRatio: ask(["budget-80"], () => budgetUsedRatio(dir, yamlText, deps.now()), null),
      credentialProbeFailed: ask(
        ["credential-probe-failed"],
        () => view?.envRefs.some((r) => !r.set) === true,
        false,
      ),
    };
    const why = [...new Set(problems)].join("; ");
    if (why !== "" && said.get(id) !== why) {
      deps.onWarn(
        `notifications: not everything about ${id} could be read, so what was told of that stands (${why})`,
      );
    }
    if (why === "") said.delete(id);
    else said.set(id, why);
    return unread.size > 0 ? { ...signal, unread: [...unread] } : signal;
  };

  return (entries) => entries.map(signalOf);
}
