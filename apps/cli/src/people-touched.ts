/**
 * The conversations a learning verb leaves out: each that used a person's profile (its log
 * holds a `people_projected` line, or the harness's people records name it). Nothing
 * derived (a distilled sample, a ratings sample, a mined case, a lesson, a watch-me
 * observation) is made from one.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readTouchedSessions, touchedUndetermined } from "@crewhaus/control-records";
import { isPeopleTouched } from "@crewhaus/event-log";

/**
 * `sessionIds` without the ones that used a profile, and how many were left out. When the
 * harness's people records cannot be read whole, every conversation is left out
 * (`undetermined`): any of them may have used one. Reads only.
 */
export function withoutTouched(
  harnessDir: string,
  sessionsDir: string,
  sessionIds: readonly string[],
): { readonly kept: string[]; readonly leftOut: number; readonly undetermined: boolean } {
  const read = readTouchedSessions(harnessDir, { sessionRoot: sessionsDir });
  if (touchedUndetermined(read)) {
    return { kept: [], leftOut: sessionIds.length, undetermined: true };
  }
  const named = new Set(read.sessions);
  const kept: string[] = [];
  let leftOut = 0;
  for (const id of sessionIds) {
    if (named.has(id) || logTouched(join(sessionsDir, `${id}.jsonl`))) leftOut += 1;
    else kept.push(id);
  }
  return { kept, leftOut, undetermined: false };
}

function logTouched(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const events = readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line) => {
        if (line.trim() === "") return [];
        try {
          return [JSON.parse(line) as { kind?: unknown }];
        } catch {
          return [];
        }
      });
    return isPeopleTouched(events);
  } catch {
    return false;
  }
}

/** The line a verb prints when it left conversations out. */
export function leftOutLine(verb: string, leftOut: number, undetermined = false): string {
  return undetermined
    ? `[${verb}] left out all ${leftOut} conversation(s): .crewhaus/run/control/people/touched.jsonl could not be read whole, so any of them may have used a person's profile\n`
    : `[${verb}] left out ${leftOut} conversation(s) that used a person's profile\n`;
}
