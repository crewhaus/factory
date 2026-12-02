/**
 * The plugin family on Home's stream (#507, #522): one of Home's own read models, folded
 * by the projector from the plugin grants ledger and the installed plugins, whose changes
 * the projector appends to the fleet's change log. The fleet log keeps one writer: a grant
 * or a revoke writes its ledger row only, and the next pass (Home's or after the CLI's
 * own grant in another process) turns that row into its event.
 *
 * - `plugin.granted` / `plugin.revoked`: one per grants ledger row, with that row's event
 *   id (scope `home`) and `{plugin, grant, gen}`; a revoke also names the harnesses whose
 *   crewhaus.yaml still loads the plugin (`stillLoadedBy`, the shape a revoke answers
 *   with), which Home's stream folds to the harnesses each subscriber may read.
 * - `plugin.installed`: a name, version or code digest not seen before; `plugin.asks-for-more`:
 *   a plugin whose standing moved into asking for more. Each once per change, with an id
 *   made from what changed, so a rebuild names it the same.
 *
 * A first projection, and one rebuilt from the start, is a baseline: it logs nothing.
 */
import { EVENT_TAXONOMY, type EventType } from "@crewhaus/control-contract";
import { type LedgerRecord, eventIdOf, lineDigestOf } from "@crewhaus/control-records";
import { type FleetChange, type HomeProjection, idMap, ownOf } from "@crewhaus/control-service";
import {
  type GrantableHarness,
  type PluginStillLoaded,
  SERVED_NOTHING,
  pluginGrantsLedger,
  readPluginGrants,
  standingFrom,
  stillLoadedBy,
} from "./plugin-grants";
import { type PluginRow, readPluginInventory } from "./plugins";

/** At most this many grant events are kept to tell the next pass which are new. */
export const PLUGIN_EVENTS_KEPT = 256;

type GrantEvent = {
  readonly eid: string;
  readonly type: "plugin.granted" | "plugin.revoked";
  readonly plugin: string;
  readonly grant: string;
  readonly gen: number;
  readonly stillLoadedBy?: readonly PluginStillLoaded[];
};

type Installed = {
  readonly version: string;
  readonly entrypointDigest: string | null;
  readonly standing: string;
};

export type PluginEventsState = {
  /** The newest grant events, oldest first. */
  events: GrantEvent[];
  /** Each installed plugin as last seen, by name. */
  installed: Record<string, Installed>;
  /** Whether `installed` was read at least once: the first read is a baseline. */
  seen?: true;
};

/** What the projection reads beside the ledger: the plugins folder and the live harnesses. */
export type PluginEventPorts = {
  readonly hangarRoot: string;
  readonly pluginsDir: string;
  liveHarnesses(): readonly GrantableHarness[];
};

/** The id of an inventory change: the same change names the same id after a rebuild. */
function changeIdOf(name: string, now: Installed, kind: string): string {
  const text = JSON.stringify({ kind, name, ...now });
  const digest = lineDigestOf(new TextEncoder().encode(text));
  // An inventory change has no ledger position: its place fields are fixed.
  return eventIdOf({ scope: "home", source: "plugins", seg: 0, off: 0, digest });
}

function line(type: EventType, at: string, fields: Record<string, unknown>): FleetChange {
  return {
    v: 1,
    type,
    at,
    ingestedAt: at,
    sensitivity: EVENT_TAXONOMY[type].sensitivity,
    ...fields,
  };
}

/**
 * Home's `plugins` projection. Its fold reads grants ledger rows; its refresh reads the
 * installed plugins and where each stands with its owner.
 *
 * First consumer: Home's projector sweep.
 */
export function pluginEventsProjection(ports: PluginEventPorts): HomeProjection<PluginEventsState> {
  return {
    name: "plugins",
    empty: () => ({ events: [], installed: idMap() }),
    sources: (hangarRoot) => ({ rows: pluginGrantsLedger(hangarRoot) }),
    fold(state, item, eid) {
      if (item.kind !== "line" || eid === undefined) return state;
      const row = item.record as LedgerRecord;
      const type =
        row["state"] === "granted"
          ? ("plugin.granted" as const)
          : row["state"] === "revoked"
            ? ("plugin.revoked" as const)
            : undefined;
      const plugin = row["plugin"];
      const grant = row["id"];
      if (type === undefined || typeof plugin !== "string" || typeof grant !== "string") {
        return state;
      }
      const gen = typeof row["gen"] === "number" ? row["gen"] : 0;
      let still: PluginStillLoaded[] | undefined;
      if (type === "plugin.revoked") {
        // Only when the plugin's inventory row is there: otherwise it cannot be told.
        const installed = readPluginInventory(ports.pluginsDir).plugins.find(
          (p: PluginRow) => p.name === plugin,
        );
        if (installed !== undefined) {
          still = stillLoadedBy(installed, SERVED_NOTHING, ports.liveHarnesses(), ports.hangarRoot);
        }
      }
      const event: GrantEvent = {
        eid,
        type,
        plugin,
        grant,
        gen,
        ...(still !== undefined ? { stillLoadedBy: still } : {}),
      };
      state.events = [...state.events, event].slice(-PLUGIN_EVENTS_KEPT);
      return state;
    },
    refresh(state, hangarRoot) {
      const grants = readPluginGrants(hangarRoot);
      if (!grants.ok) return state;
      const inventory = readPluginInventory(ports.pluginsDir, standingFrom(grants.grants));
      const installed = idMap<Installed>();
      for (const row of inventory.plugins) {
        Object.defineProperty(installed, row.name, {
          value: {
            version: row.version,
            entrypointDigest: row.entrypointDigest,
            standing: row.grant.state,
          },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      if (state.seen === true && JSON.stringify(installed) === JSON.stringify(state.installed)) {
        return state;
      }
      return { ...state, installed, seen: true };
    },
    changes(before, after, at) {
      const out: FleetChange[] = [];
      const known = new Set(before.events.map((e) => e.eid));
      for (const event of after.events) {
        if (known.has(event.eid)) continue;
        out.push(
          line(event.type, at, {
            eid: event.eid,
            payload: {
              plugin: event.plugin,
              grant: event.grant,
              gen: event.gen,
              ...(event.stillLoadedBy !== undefined ? { stillLoadedBy: event.stillLoadedBy } : {}),
            },
          }),
        );
      }
      // The installed plugins' first read is a baseline: nothing was "installed" by it.
      if (before.seen !== true) return out;
      for (const name of Object.keys(after.installed)) {
        const now = ownOf(after.installed, name) as Installed;
        const was = ownOf(before.installed ?? {}, name);
        if (
          was === undefined ||
          was.version !== now.version ||
          was.entrypointDigest !== now.entrypointDigest
        ) {
          out.push(
            line("plugin.installed", at, {
              eid: changeIdOf(name, now, "installed"),
              payload: { plugin: name, version: now.version },
            }),
          );
        }
        if (now.standing === "asks-for-more" && was?.standing !== "asks-for-more") {
          out.push(
            line("plugin.asks-for-more", at, {
              eid: changeIdOf(name, now, "asks-for-more"),
              payload: { plugin: name, version: now.version },
            }),
          );
        }
      }
      return out;
    },
  };
}
