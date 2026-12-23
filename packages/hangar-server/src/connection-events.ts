/**
 * Connections on Home's stream (#515, #507): one of Home's own read models, folded by the
 * projector from the connections log, whose changes the projector appends to the fleet's
 * change log. The fleet log keeps one writer: adding, syncing or removing a connection
 * writes its own log only, and the next pass (Home's, or after the CLI's own command in
 * another process) turns each line into its event.
 *
 * `connection.added`, `connection.state` and `connection.removed`: one per line, with that
 * line's event id and `{connection, kind, state}`: a repository's, a GitHub App's or an
 * installation's. No label, repository, path, credential or owner is in one.
 *
 * A first projection, and one rebuilt from the start, is a baseline: it logs nothing.
 */
import {
  CONNECTION_KINDS,
  CONNECTION_STATES,
  type ConnectionKind,
  type ConnectionState,
  EVENT_TAXONOMY,
  isId,
} from "@crewhaus/control-contract";
import { type LedgerRecord, connectionsLedger } from "@crewhaus/control-records";
import type { FleetChange, HomeProjection } from "@crewhaus/control-service";

/** At most this many events are kept to tell the next pass which are new. */
export const CONNECTION_EVENTS_KEPT = 256;

const TYPES = {
  added: "connection.added",
  state: "connection.state",
  removed: "connection.removed",
} as const;

type ConnectionEvent = {
  readonly eid: string;
  readonly type: (typeof TYPES)[keyof typeof TYPES];
  readonly connection: string;
  readonly kind: ConnectionKind;
  readonly state: ConnectionState;
};

export type ConnectionEventsState = {
  /** The newest events, oldest first. */
  events: ConnectionEvent[];
};

/**
 * Home's `connections` projection.
 *
 * First consumer: Home's projector sweep.
 */
export function connectionEventsProjection(): HomeProjection<ConnectionEventsState> {
  return {
    name: "connections",
    empty: () => ({ events: [] }),
    sources: (hangarRoot) => ({ rows: connectionsLedger(hangarRoot) }),
    fold(state, item, eid) {
      if (item.kind !== "line" || eid === undefined) return state;
      // A line with no kind is a repository's: the log held only those before kinds existed.
      const { id, event, state: to, kind = "repository" } = item.record as LedgerRecord;
      if (
        typeof id !== "string" ||
        !isId("con", id) ||
        typeof event !== "string" ||
        !Object.hasOwn(TYPES, event) ||
        !(CONNECTION_STATES as readonly unknown[]).includes(to) ||
        !(CONNECTION_KINDS as readonly unknown[]).includes(kind)
      ) {
        return state;
      }
      const next: ConnectionEvent = {
        eid,
        type: TYPES[event as keyof typeof TYPES],
        connection: id,
        kind: kind as ConnectionKind,
        state: to as ConnectionState,
      };
      state.events = [...state.events, next].slice(-CONNECTION_EVENTS_KEPT);
      return state;
    },
    changes(before, after, at) {
      const known = new Set(before.events.map((e) => e.eid));
      return after.events
        .filter((event) => !known.has(event.eid))
        .map(
          (event): FleetChange => ({
            v: 1,
            type: event.type,
            at,
            ingestedAt: at,
            sensitivity: EVENT_TAXONOMY[event.type].sensitivity,
            eid: event.eid,
            payload: { connection: event.connection, kind: event.kind, state: event.state },
          }),
        );
    },
  };
}
