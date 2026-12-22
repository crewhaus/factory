/**
 * The list of what each harness knows that disagrees, kept up while Home runs (#520), for the
 * `source-conflict` items of the inbox. A read of the inbox opens no store: this sweep does,
 * a few harnesses at a time, and keeps what it found in Home's index by ref alone.
 *
 * A harness is looked at when the files it is compared from changed since it last was, and
 * once an hour besides: a fact also stops counting by its own time, which changes no file.
 *
 * What is kept names nothing by an id it no longer has. A fact marked personal is named by its
 * handle only, so whoever sees that its store moved ({@link recheckConflictsOf}) takes the
 * conflicts that named it off the list, whether or not it is their turn to be compared again.
 */
import {
  conflictSnapshotRecord,
  conflictSnapshotRel,
  readConflictSnapshot,
} from "@crewhaus/attention";
import { writeIndexRecord } from "@crewhaus/control-records";
import { HarnessRead, currentItems } from "@crewhaus/knowledge-index";
import { type ConflictHarness, conflictMarksOf, conflictsOf } from "../knowledge-conflicts";
import type { Sweep } from "../scheduler-host";
import { type HomePorts, knownHarnesses } from "../sweeps";

/** How often the sweep runs. */
export const CONFLICT_SWEEP_EVERY_MS = 60_000;
/** At most this many harnesses are looked at on one tick. */
export const CONFLICT_SWEEP_PER_TICK = 4;
/** A harness whose files did not change is looked at again after this long. */
export const CONFLICT_LOOK_AGAIN_MS = 3_600_000;

type Looked = { readonly marks: string; readonly at: number };

/** What each harness's files were when it was last looked at, by Home's root and harness. */
const looked = new Map<string, Looked>();
/** When each harness last had its turn. */
const turns = new Map<string, number>();
let turn = 0;

const keyOf = (hangarRoot: string, hrn: string): string => `${hangarRoot}\0${hrn}`;
const iso = (ms: number): string => new Date(ms).toISOString();

/** Test seam: forget every turn. */
export function _resetConflictSweepForTest(): void {
  looked.clear();
  turns.clear();
  turn = 0;
}

/** Look at one harness now and keep what was found. Throws what the stores throw. */
async function lookAt(hangarRoot: string, harness: ConflictHarness, now: number): Promise<void> {
  const { conflicts, truncated } = await conflictsOf(harness, () => now);
  // A harness that never disagreed with itself has no file for it.
  if (conflicts.length === 0 && readConflictSnapshot(hangarRoot, harness.id) === undefined) return;
  const written = writeIndexRecord(
    hangarRoot,
    conflictSnapshotRel(harness.id),
    conflictSnapshotRecord(iso(now), {
      conflicts: conflicts.map((each) => each.conflict),
      truncated,
    }),
  );
  if (!written.ok) throw new Error(written.reason);
}

/**
 * Leave out of the kept list every conflict that names this item: it is about to be personal,
 * and personal data is named by its handle only. The next sweep looks at the harness again.
 */
export function dropConflictsOf(hangarRoot: string, hrn: string, ref: string): void {
  keepConflicts(hangarRoot, hrn, (each) => each !== ref);
}

/**
 * Leave out of the kept list every conflict that names an item its store does not have under
 * that id now: one that became personal, or was erased. Opens no store when the list names no
 * such item. When the stores can't be read nobody can tell, so every conflict that names one
 * goes. A project source is no item and is never personal: a conflict between two of them
 * stays until the harness is compared again.
 */
export async function recheckConflictsOf(
  hangarRoot: string,
  harness: ConflictHarness,
  now: number,
): Promise<void> {
  const before = `${harness.id}/knowledge/`;
  const itemOf = (ref: string): string | undefined =>
    ref.startsWith(before) ? ref.slice(before.length) : undefined;
  const ids = (readConflictSnapshot(hangarRoot, harness.id)?.conflicts ?? [])
    .flatMap(({ a, b }) => [itemOf(a.ref), itemOf(b.ref)])
    .filter((id) => id !== undefined);
  if (ids.length === 0) return;
  let there: ReadonlySet<string> = new Set();
  try {
    const read = new HarnessRead({
      harnessDir: harness.dir,
      hrn: harness.id,
      now: () => new Date(now),
    });
    there = new Set((await currentItems(read, ids)).keys());
  } catch {
    // Nothing is known to be there.
  }
  keepConflicts(hangarRoot, harness.id, (ref) => {
    const id = itemOf(ref);
    return id === undefined || there.has(id);
  });
}

/** Keep the conflicts whose two sides are both named by a ref this allows. */
function keepConflicts(hangarRoot: string, hrn: string, named: (ref: string) => boolean): void {
  const kept = readConflictSnapshot(hangarRoot, hrn);
  const conflicts = kept?.conflicts.filter(({ a, b }) => named(a.ref) && named(b.ref));
  if (kept === undefined || conflicts?.length === kept.conflicts.length) return;
  looked.delete(keyOf(hangarRoot, hrn));
  const written = writeIndexRecord(
    hangarRoot,
    conflictSnapshotRel(hrn),
    conflictSnapshotRecord(kept.at, { ...kept, conflicts: conflicts ?? [] }),
  );
  if (!written.ok) throw new Error(written.reason);
}

export const KNOWLEDGE_CONFLICTS_SWEEP: Sweep<HomePorts> = {
  name: "knowledge-conflicts",
  everyMs: CONFLICT_SWEEP_EVERY_MS,
  run: async ({ home, now, warn }) => {
    const { hangarRoot } = home;
    const turnOf = ({ id }: ConflictHarness): number => turns.get(keyOf(hangarRoot, id)) ?? -1;
    let budget = CONFLICT_SWEEP_PER_TICK;
    for (const harness of [...knownHarnesses(home)].sort((a, b) => turnOf(a) - turnOf(b))) {
      const key = keyOf(hangarRoot, harness.id);
      try {
        const marks = conflictMarksOf(harness, () => now);
        const before = looked.get(key);
        const age = before === undefined ? 0 : now - before.at;
        if (before?.marks === marks && age >= 0 && age < CONFLICT_LOOK_AGAIN_MS) continue;
        if (budget === 0) {
          await recheckConflictsOf(hangarRoot, harness, now);
          continue;
        }
        budget -= 1;
        turns.set(key, ++turn);
        await lookAt(hangarRoot, harness, now);
        looked.set(key, { marks, at: now });
      } catch {
        // Its id and nothing else: a reason can hold a path.
        warn(`what ${harness.id} knows could not be compared`);
        await recheckConflictsOf(hangarRoot, harness, now).catch(() => {});
      }
    }
  },
};
