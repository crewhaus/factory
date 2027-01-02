/**
 * One read of a harness's runs model, and what it says of its runs' marks. A module of its own,
 * so that the people check (`../people-marks`) and the routes of a run (`./runs`), which ask each
 * other's questions, both build on it.
 */
import {
  type ModelRead,
  RUNS_PROJECTION,
  type RunLineage,
  type RunsState,
  readModel,
  runLineageOf,
} from "@crewhaus/control-service";
import { holdsPeople } from "../sessions";

/** What one read of a harness's runs model says of its runs' marks ({@link runLineageOf}). */
export function lineageOfRead(dir: string, read: ModelRead<RunsState> | undefined): RunLineage {
  return runLineageOf(read, { peopleHeld: holdsPeople(dir) });
}

/** A harness's runs read model as of now; `undefined` when it cannot be read. */
export function runsReadOf(
  deps: { readonly hangarRoot: string; readonly now: () => number },
  hrn: string,
  dir: string,
): ModelRead<RunsState> | undefined {
  try {
    return readModel<RunsState>(deps.hangarRoot, hrn, dir, RUNS_PROJECTION, deps.now());
  } catch {
    return undefined;
  }
}
