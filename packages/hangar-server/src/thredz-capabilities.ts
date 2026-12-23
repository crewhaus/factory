/**
 * What Home can do with each kind of object in a Thredz workspace, as data, and what one key
 * of a harness's makes of it. `knowledge.thredz.status` answers this table for every key the
 * harness uses, after asking Thredz what the key may do.
 */
import {
  THREDZ_OBJECTS,
  type ThredzCapability,
  type ThredzObject,
} from "@crewhaus/control-contract";

/** What asking Thredz about a key answered: whether it answered, and what the key may reach. */
export type ThredzProbe = {
  readonly reachable: boolean;
  /** Thredz knows the key. */
  readonly accepted: boolean;
  /** The key may read the wiki. */
  readonly wiki: boolean;
  /** The key may manage the account's keys. */
  readonly admin: boolean;
  /** What to do about a redirect, for each question that was answered with one. */
  readonly redirected?: { readonly wiki?: string; readonly admin?: string };
};

type Access = "key" | "wiki" | "admin";

type Row = {
  /** What a read needs, or `false` when Home reads none. */
  readonly read: Access | false;
  /** What a change needs, or `false` when Home makes none. */
  readonly write: Access | false;
  /** What to do about what Home does not. */
  readonly reason?: string;
};

export const THREDZ_CAPABILITIES: Readonly<Record<ThredzObject, Row>> = {
  article: {
    read: "wiki",
    write: "wiki",
    reason: "Trash, restore and checked marks also need a key that manages the wiki.",
  },
  space: { read: "wiki", write: false, reason: "Create and manage spaces in Thredz." },
  record: { read: "key", write: "key" },
  schema: { read: "key", write: false, reason: "Edit schemas in Thredz." },
  goal: { read: "key", write: false, reason: "The harness keeps its goals there up to date." },
  task: { read: "key", write: "key", reason: "Create tasks in Thredz." },
  view: { read: "key", write: false, reason: "Edit views in Thredz." },
  dashboard: { read: "key", write: "key", reason: "Home adds cards. Change the rest in Thredz." },
  listener: { read: "key", write: "key", reason: "How many there can be is up to the plan." },
  webhook: { read: "key", write: false, reason: "Manage webhooks in Thredz." },
  connector: { read: "key", write: false, reason: "Manage connectors in Thredz." },
  activity: { read: "key", write: false, reason: "Thredz writes this itself." },
  credential: { read: "admin", write: "admin", reason: "Remove keys in Thredz." },
  message: {
    read: false,
    write: false,
    reason: "These belong to the harness's messaging tools.",
  },
};

const NO_KEY = "There is no key for this here.";
const NO_ANSWER = "Thredz could not be reached.";
const NOT_ACCEPTED = "Thredz did not accept this key.";
const LACKS: Readonly<Record<Exclude<Access, "key">, string>> = {
  wiki: "This key can't reach the wiki.",
  admin: "This key can't manage the account.",
};

/**
 * What one key lets Home do with each kind of object, in the table's order. No `probe` is a
 * key the harness names and does not have.
 */
export function capabilitiesOf(probe: ThredzProbe | undefined): readonly ThredzCapability[] {
  const none =
    probe === undefined
      ? NO_KEY
      : !probe.reachable
        ? NO_ANSWER
        : !probe.accepted
          ? NOT_ACCEPTED
          : probe.redirected?.wiki;
  const has = (needs: Access | false): boolean =>
    none === undefined && needs !== false && (needs === "key" || probe?.[needs] === true);
  return THREDZ_OBJECTS.map((object) => {
    const row = THREDZ_CAPABILITIES[object];
    const read = has(row.read);
    const write = has(row.write);
    const needs = row.read === "wiki" || row.read === "admin" ? row.read : undefined;
    const reason =
      none ??
      (needs !== undefined && !read ? (probe?.redirected?.[needs] ?? LACKS[needs]) : row.reason);
    return { object, read, write, ...(reason !== undefined ? { reason } : {}) };
  });
}
