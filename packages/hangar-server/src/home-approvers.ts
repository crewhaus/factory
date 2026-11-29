/**
 * Who may decide on a harness, as Home decides it: on every harness Home's access records
 * govern, from those records (exactly the list the projection writer writes there), and
 * never `absent`; on any other harness, from the harness's own approver projection, read
 * fresh for the call. Every Home door that settles a decision goes through the one reader
 * Home's control service is wired with.
 *
 * Beside it, the hold every such door applies on a governed harness: a decision is made
 * only while the harness's own list is in place, so the harness's own list matches Home's
 * records whenever Home decides. The hold never decides class: class always comes from the
 * reader.
 */
import { realpathSync } from "node:fs";
import {
  type AccessHarness,
  type AccessSnapshotRead,
  approverReadFromRecords,
} from "@crewhaus/access-control";
import { type ApproverRead, createApproverReader } from "@crewhaus/control-records";

/** What a door says when a governed harness's list is not in place. */
export const APPROVERS_UNSYNCED = {
  reason: "approvers_unsynced",
  message:
    "This harness's list of who may decide is not in place, so nothing is decided here until it is.",
  remedy: "Run `crewhaus access sync`, then decide again.",
  verb: "crewhaus access sync",
} as const;

export type HomeApproverInput = {
  /** Home's root: the access records and the owner's settings. */
  readonly hangarRoot: string;
  /** Home's access snapshot as it stands now. */
  readonly snapshot: () => AccessSnapshotRead;
  /** Every registered harness, as the access records name it. */
  readonly harnesses: () => readonly AccessHarness[];
  readonly now: () => number;
};

const realOr = (dir: string): string | undefined => {
  try {
    return realpathSync(dir);
  } catch {
    return undefined;
  }
};

/** The registered harness at `harnessDir`: by its directory as given, then by real path. */
function harnessAt(
  harnesses: readonly AccessHarness[],
  harnessDir: string,
): AccessHarness | undefined {
  const exact = harnesses.find((harness) => harness.dir === harnessDir);
  if (exact !== undefined) return exact;
  const real = realOr(harnessDir);
  if (real === undefined) return undefined;
  return harnesses.find((harness) => realOr(harness.dir) === real);
}

/** One read of the harness's own file, made now for this call. */
const freshFileRead = (harnessDir: string, now: number): ApproverRead =>
  createApproverReader({ now: () => now })(harnessDir);

/**
 * Home's approvers reader. A harness Home's records govern answers from those records,
 * `present` or `unreadable`; a registered harness they do not govern, and a directory that
 * is no registered harness, answer from a fresh read of the harness's own file. A fault
 * anywhere answers `unreadable`, so nothing is decided on it.
 *
 * First consumer: Home's control service, through `wireControl`'s `approvers`.
 */
export function homeApproverReader(input: HomeApproverInput): (harnessDir: string) => ApproverRead {
  return (harnessDir) => {
    try {
      const now = input.now();
      const harness = harnessAt(input.harnesses(), harnessDir);
      if (harness !== undefined) {
        const fromRecords = approverReadFromRecords({
          root: input.hangarRoot,
          snapshot: input.snapshot(),
          harness,
          now,
        });
        if (fromRecords !== undefined) return fromRecords;
      }
      return freshFileRead(harnessDir, now);
    } catch (err) {
      return {
        state: "unreadable",
        reason: `who may decide here cannot be read: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };
}

/**
 * Whether the harness's own list of who may decide is in place as Home's records require:
 * `true` unless those records govern the harness and a fresh read of its file is not
 * `present`, or names another Home's root as the one that wrote it. Records that cannot be
 * read answer `false`.
 *
 * First consumers: every Home door that settles a decision.
 */
export function approverListInPlace(input: {
  readonly hangarRoot: string;
  readonly snapshot: AccessSnapshotRead;
  readonly harness: AccessHarness;
  readonly dir: string;
  readonly now: number;
}): boolean {
  try {
    const fromRecords = approverReadFromRecords({
      root: input.hangarRoot,
      snapshot: input.snapshot,
      harness: input.harness,
      now: input.now,
    });
    if (fromRecords === undefined) return true;
    if (fromRecords.state !== "present") return false;
    const file = freshFileRead(input.dir, input.now);
    // In place means written from these records: a list naming another Home's root is not.
    return (
      file.state === "present" && file.projection.accessRoot === fromRecords.projection.accessRoot
    );
  } catch {
    return false;
  }
}

/** The same check, from what a Home request already holds. */
export function homeListInPlace(
  deps: {
    readonly hangarRoot: string;
    readonly home: { readonly signIn: { snapshot(): AccessSnapshotRead } };
    readonly now: () => number;
  },
  entry: { readonly id: string; readonly dir: string; readonly groups: readonly string[] },
  dir: string,
): boolean {
  let snapshot: AccessSnapshotRead;
  try {
    snapshot = deps.home.signIn.snapshot();
  } catch {
    return false;
  }
  return approverListInPlace({
    hangarRoot: deps.hangarRoot,
    snapshot,
    harness: { id: entry.id, dir: entry.dir, groups: entry.groups },
    dir,
    now: deps.now(),
  });
}
