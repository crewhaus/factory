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
 * nothing Home could not read says that a condition is over. What opens and does not parse
 * was not read either, and its reader says so. What is known of a kind is told all the same
 * when more of it could not be read: one such file keeps back no dream and no spending that
 * was read. Reads only.
 */
import { constants, accessSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { folderReadable } from "@crewhaus/attention";
import {
  type HarnessSignal,
  type NotificationKind,
  SPEC_KINDS,
  STATE_KEYED_KINDS,
} from "@crewhaus/attention/notifications";
import { controlPaths } from "@crewhaus/control-records";
import { BASELINES_FILENAME, INDEX_FILENAME } from "@crewhaus/eval-report";
import { countOpenIncidents } from "@crewhaus/harness-inventory";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { pendingApprovalsOf } from "./approvals";
import { budgetUsedRatio } from "./budget";
import { SAFE_SEGMENT_RE } from "./constants";
import { evalHealth, evalHealthyFlag } from "./evals";
import { cadenceToMs, dreamOverdue } from "./health";
import { runsView } from "./runs";
import { declaredCadences, readDreamStates } from "./schedulers";
import { isSpecText, readSpecFile } from "./spec-read";
import { specView } from "./spec-view";

/** How many of a harness's newest runs are looked at for an exit. */
const RECENT_RUNS = 20;

/**
 * What is at `path`: `shut` is anything that is there and cannot be read or entered, a link
 * whose target is away among them.
 */
function lookAt(path: string): "nothing" | "file" | "folder" | "shut" {
  try {
    lstatSync(path);
  } catch (err) {
    return (err as { code?: unknown }).code === "ENOENT" ? "nothing" : "shut";
  }
  try {
    const folder = statSync(path).isDirectory();
    accessSync(path, folder ? constants.R_OK | constants.X_OK : constants.R_OK);
    return folder ? "folder" : "file";
  } catch {
    return "shut";
  }
}

/** Whether anything in a folder, if there is one, is {@link lookAt shut}, `levels` down. */
function shutBelow(path: string, levels: number): boolean {
  if (levels === 0 || lookAt(path) === "nothing") return false;
  try {
    return readdirSync(path).some((name) => {
      const at = join(path, name);
      const found = lookAt(at);
      return found === "shut" || (found === "folder" && shutBelow(at, levels - 1));
    });
  } catch {
    return true;
  }
}

/**
 * Whether the record at `rel` in a harness that can be entered is there and cannot be read.
 * It walks the way down, because what is below something that cannot be entered reads as
 * missing on Windows: only where nothing at all is on the way are there no records.
 */
function shut(harnessDir: string, rel: string, kind: "file" | "folder" = "file"): boolean {
  const steps = rel.split(sep);
  let at = harnessDir;
  for (const [i, step] of steps.entries()) {
    at = join(at, step);
    const found = lookAt(at);
    if (found === "nothing") return false;
    const last = i === steps.length - 1;
    if (found === "shut" || (found === "file" && !(last && kind === "file"))) return true;
  }
  return false;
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
    const yamlText = away ? "" : (readSpecFile(join(dir, "crewhaus.yaml")) ?? "");
    if (!away && (view?.specUnreadable === true || !isSpecText(yamlText))) {
      unknown(SPEC_KINDS, "its spec is missing or unreadable");
    }
    const specName = view?.specName ?? entry.specName;
    const evals = join(".crewhaus", "evals");
    const dreams = join(".crewhaus", "dream");
    /** Whether the records each kind is read from are shut. */
    const files: ReadonlyArray<readonly [NotificationKind, () => boolean]> = [
      ["incident-opened", () => shut(dir, join(".crewhaus", "incidents"), "folder")],
      [
        "eval-gate-failed",
        () => [INDEX_FILENAME, BASELINES_FILENAME].some((name) => shut(dir, join(evals, name))),
      ],
      // Below these two folders, whoever reads what is there says what it could not.
      ["dream-overdue", () => shut(dir, dreams, "folder")],
      ["budget-80", () => shut(dir, controlPaths(dir).budgetDir, "folder")],
    ];
    for (const [kind, isShut] of away ? [] : files) {
      if (ask([kind], isShut, false)) unknown([kind], `the records for ${kind} cannot be opened`);
    }

    const signal: HarnessSignal = {
      harnessId: id,
      specName,
      groups: entry.groups,
      // An unreadable count raises nothing: the signal's count is a number.
      pendingApprovals: away ? 0 : ask([], () => pendingApprovalsOf(dir) ?? 0, 0),
      procState,
      evalHealthy: ask(
        ["eval-gate-failed"],
        () => {
          const health = evalHealth(join(dir, evals), specName);
          if (health.unreadable === true) {
            throw new Error("its eval history was not read to its newest run");
          }
          return evalHealthyFlag(health);
        },
        null,
      ),
      openIncidents: ask(["incident-opened"], () => countOpenIncidents(dir), 0),
      overdueDreams: ask(
        ["dream-overdue"],
        () => {
          const cadence = cadenceToMs(declaredCadences(yamlText).dream ?? null);
          const { states, unreadable } = readDreamStates(dir);
          if (
            unreadable.length > 0 ||
            shutBelow(join(dir, dreams), 2) ||
            // Its own spec's state: a file where that folder should be is no stray one.
            (SAFE_SEGMENT_RE.test(specName) && shut(dir, join(dreams, specName, "state.json")))
          ) {
            unknown(["dream-overdue"], "the state of a dream cannot be read");
          }
          return states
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
      budgetUsedRatio: ask(
        ["budget-80"],
        () => {
          const used = budgetUsedRatio(dir, yamlText, deps.now());
          if (used?.whole === false) {
            unknown(["budget-80"], "its budget records were not read whole");
          }
          return used?.ratio ?? null;
        },
        null,
      ),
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
