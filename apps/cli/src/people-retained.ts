/**
 * A copy of a harness's state kept with its people records (`--include-people`), recorded
 * in the people vault before it is made, so erasing a person names every such copy of a
 * harness they used a profile in. The record holds when, what kind, and the harness's id:
 * nothing from the copy.
 */
import { join, resolve } from "node:path";
import {
  openHangarRegistry,
  readHarnessIdentityFile,
  resolveHangarRoot,
} from "@crewhaus/harness-registry";
import { openVault } from "@crewhaus/people/vault";

/** The harness's id: the registry's row for its folder, else its own `harness.json`. */
function harnessIdOf(
  env: Readonly<Record<string, string | undefined>>,
  harnessDir: string,
): string | undefined {
  try {
    const row = openHangarRegistry({ env: { ...env, CREWHAUS_NO_REGISTRY: "1" } }).get(
      resolve(harnessDir),
    );
    if (row !== undefined) return row.id;
  } catch {
    // No registry: the harness's own id, if it has one.
  }
  return readHarnessIdentityFile(harnessDir)?.id;
}

/**
 * Record a copy of `harnessDir`'s state kept with its people records. `false` when profiles
 * are not set up on this computer: there is no erasure for it to be named in. Needs no key.
 */
export async function recordRetainedCopy(
  env: Readonly<Record<string, string | undefined>>,
  harnessDir: string,
  kind: "backup" | "archive",
  now: () => number = Date.now,
): Promise<boolean> {
  const vault = openVault({ root: join(resolveHangarRoot(env), "people") });
  if (!vault.ok) return false;
  const hrn = harnessIdOf(env, harnessDir);
  return vault.appendRetained({
    at: new Date(now()).toISOString(),
    kind,
    ...(hrn !== undefined ? { hrn } : {}),
  });
}
