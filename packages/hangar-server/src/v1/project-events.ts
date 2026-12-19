/**
 * The harness's project events as stream events (#515, module brief 336): the bindings' and
 * the project record's own log, one envelope per line. Home's stream carries the other
 * `connection.*` events, from Home's connections log (`../connection-events`).
 *
 * An envelope is built field by field from the closed line: a connection id, states, counts
 * and a week. A line that is not one of the log's events advances the cursor and sends
 * nothing.
 */
import { EVENT_TAXONOMY } from "@crewhaus/control-contract";
import { projectEventOf, projectEventsLedger } from "@crewhaus/control-records";
import type { EnvelopeFields, StreamSourceDecl } from "./event-map";

/** A project event line as its event, for `harness`. */
export function projectLineEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
): EnvelopeFields | undefined {
  const line = projectEventOf(record);
  if (line === undefined) return undefined;
  const at = new Date(line.at).toISOString();
  return {
    type: line.type,
    at,
    ingestedAt: at,
    harness,
    sensitivity: EVENT_TAXONOMY[line.type].sensitivity,
    payload: {
      ...(line.connection !== undefined ? { connection: line.connection } : {}),
      ...(line.state !== undefined ? { state: line.state } : {}),
      ...(line.sync !== undefined ? { sync: line.sync } : {}),
      ...(line.counts !== undefined
        ? {
            counts: {
              included: line.counts.included,
              omitted: line.counts.omitted,
              sources: line.counts.sources,
            },
          }
        : {}),
      ...(line.week !== undefined ? { week: line.week } : {}),
    },
  };
}

export const PROJECT_STREAM_SOURCE: StreamSourceDecl = {
  name: "project",
  source: projectEventsLedger,
  eventOf: projectLineEvent,
};
