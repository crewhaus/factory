/**
 * What is left in Home of an app whose record was removed: its secrets in Home's store, a
 * token issued under it, a connection it backed, or a harness's binding to one. Removing the
 * record comes first, so nothing more is issued; a step that stopped after it, or a store that
 * refused, leaves the rest to be finished by the sweep or by disconnecting the app again.
 *
 * An app's secrets count as left until the store confirmed deleting all of them
 * (`connections/github-cleared.json`, connection ids only, `0600`). A list that cannot be
 * read confirms nothing: they are deleted again, which is safe to do twice.
 */
import { isId } from "@crewhaus/control-contract";
import {
  type ConnectionRecord,
  readHomeInstallationBindings,
  readRecordFile,
} from "@crewhaus/control-records";
import type { Secrets } from "@crewhaus/secrets-manager";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import { pendingConversions } from "./flows";
import { readIssued, whileHeld } from "./issued";
import { type AppSecretKind, deleteAppSecrets } from "./secrets";

const CLEARED_FILE = "connections/github-cleared.json";
const CLEARED_MAX_BYTES = 1024 * 1024;

function clearedApps(hangarRoot: string): ReadonlySet<string> {
  const read = readRecordFile(hangarRoot, CLEARED_FILE, CLEARED_MAX_BYTES);
  if (!read.ok || read.truncated) return new Set();
  try {
    const body = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as Record<string, unknown>;
    const apps = body["v"] === 1 && Array.isArray(body["apps"]) ? body["apps"] : [];
    return new Set(apps.filter((con): con is string => isId("con", con)));
  } catch {
    return new Set();
  }
}

/**
 * Removed apps whose secrets the store has not confirmed deleting, one GitHub never numbered
 * for Home included: its key is stored before its number is. Reads only.
 */
export function unclearedApps(
  hangarRoot: string,
  byId: ReadonlyMap<string, ConnectionRecord>,
): readonly ConnectionRecord[] {
  const removed = [...byId.values()].filter(
    (c) => c.kind === "github-app" && c.state === "removed",
  );
  if (removed.length === 0) return [];
  const cleared = clearedApps(hangarRoot);
  return removed.filter((c) => !cleared.has(c.id));
}

/**
 * Delete a removed app's secrets; answers the ones the store would not delete. An app is on
 * the list of cleared ones only while the last try deleted everything, so the sweep takes one
 * that has a secret again.
 */
export async function clearApp(
  home: { readonly hangarRoot: string; readonly secrets: Secrets },
  con: string,
): Promise<readonly AppSecretKind[]> {
  const left = await deleteAppSecrets(home.secrets, con);
  // When this is not written the secrets are deleted once more, and nothing is lost.
  await markCleared(home.hangarRoot, con, left.length === 0);
  return left;
}

/** Put an app on the list of cleared ones, or take it off. */
export async function markCleared(
  hangarRoot: string,
  con: string,
  cleared: boolean,
): Promise<void> {
  await whileHeld(hangarRoot, () => {
    const apps = new Set(clearedApps(hangarRoot));
    if (apps.has(con) === cleared) return;
    if (cleared) apps.add(con);
    else apps.delete(con);
    writeFileSafe(
      hangarRoot,
      CLEARED_FILE,
      `${JSON.stringify({ v: 1, apps: [...apps].sort() }, null, 2)}\n`,
      { overwrite: true, createParents: true, mode: 0o600 },
    );
  });
}

/** Whether anything is left in Home of a removed app. Reads only. */
export function appHasRemains(
  hangarRoot: string,
  byId: ReadonlyMap<string, ConnectionRecord>,
  con: string,
): boolean {
  if (unclearedApps(hangarRoot, byId).some((app) => app.id === con)) return true;
  if (pendingConversions(hangarRoot).some(({ flow }) => flow.connection === con)) return true;
  const issued = readIssued(hangarRoot);
  if (issued.state === "unreadable" || issued.tokens.some((t) => t.app === con)) return true;
  const under = (c: ConnectionRecord | undefined): boolean =>
    c?.app === con || (c?.installation !== undefined && byId.get(c.installation)?.app === con);
  if ([...byId.values()].some((c) => c.state !== "removed" && under(c))) return true;
  const recorded = readHomeInstallationBindings(hangarRoot);
  return (
    recorded.state === "present" &&
    Object.values(recorded.bindings).some((named) =>
      Object.values(named).some((b) => under(byId.get(b.connection))),
    )
  );
}
