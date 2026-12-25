/**
 * Getting at the dataset registry without owning any of it.
 *
 * Everything here is plumbing around `@crewhaus/dataset-registry`'s own
 * file-backed implementation: where the root is, which versions exist, and
 * turning the three ways a record read can fail into a `Loaded` the caller
 * has to branch on. The record LAYOUT, the name grammar, the version
 * ordering, the per-sample hashes and the immutability rule all stay where
 * they are — this package would drift the first time one of them changed.
 *
 * Two decisions worth stating:
 *
 *   - THE NAME GRAMMAR IS NOT COPIED HERE. `createFileBackedRegistry` refuses
 *     a name its grammar rejects, so {@link listVersions} asks the registry
 *     (via a `list`, which validates the name before touching the disk)
 *     rather than re-deriving `^[A-Za-z0-9_-][A-Za-z0-9_.-]*$` in a second
 *     place that can fall out of step.
 *   - THE ROOT IS CONTAINED, INCLUDING THE ONE FROM THE ENVIRONMENT.
 *     `defaultDatasetsRoot()` reads `CREWHAUS_DATASETS_DIR`, so an exported
 *     variable can point a tool at a registry outside the workspace. It goes
 *     through the same `resolveSafe` gate as a caller-supplied path, and
 *     every result says which of the three sources the root came from — a
 *     tool that reads a different registry than the operator thinks it does
 *     is a tool that reports the wrong dataset as clean.
 *   - EVERY PATH UNDER THE ROOT IS CONTAINED TOO, not only the root (0.7.1,
 *     security-6#7, flag-truth-3#3). The registry joins `<root>/<name>` and
 *     `<root>/<name>/<version>.json` and follows whatever is there, so a
 *     dataset directory linked out of the workspace took DatasetPut's write
 *     and fed DatasetInspect/Lint/Mine an outside record. {@link openRegistry}
 *     hands back a registry whose every operation first resolves the paths it
 *     is about to touch, physically, and refuses one that lands outside the
 *     workspace or a record that is not a regular file. A link that stays
 *     inside the workspace (a dataset shared between two harnesses in one
 *     repository) still works.
 */
import { existsSync, statSync } from "node:fs";
import { defaultDatasetsRoot } from "@crewhaus/dataset-ops";
import {
  type DatasetRecord,
  type DatasetRegistry,
  DatasetRegistryError,
  type DatasetSplit,
  assertDatasetName,
  assertDatasetVersion,
  compareVersions,
  createFileBackedRegistry,
} from "@crewhaus/dataset-registry";
import type { Sample } from "@crewhaus/eval-dataset";
import { joinRel, probeKind, resolveContained } from "@crewhaus/tool-safety/fs";
import { type SafePath, ToolPermissionError, resolveSafe, workspaceRoot } from "../paths";
import { type Loaded, errorMessage, fail, renderGiven } from "./result";

/** Where the root came from, so a result can say so. */
export type RootSource = "input" | "env" | "default";

export type RegistryRoot = {
  readonly safe: SafePath;
  /** Workspace-relative, `/`-separated — what a result echoes. */
  readonly rel: string;
  readonly source: RootSource;
  /** False is an ANSWER for a reader ("no registry here yet") and a refusal
   *  for a writer, which is why it is reported rather than thrown. */
  readonly exists: boolean;
};

/** The registry root convention, shared with the emitted eval-bundle harness. */
export const DEFAULT_REGISTRY_REL = ".crewhaus/datasets";

/**
 * Resolve the registry root: the caller's `registryDir`, else
 * `CREWHAUS_DATASETS_DIR`, else `.crewhaus/datasets`. Contained in every
 * case. The environment variable is read through `defaultDatasetsRoot()` so
 * this package and the CLI cannot disagree about what the default is.
 */
export function resolveRegistryRoot(toolName: string, given?: string): Loaded<RegistryRoot> {
  const envRoot = defaultDatasetsRoot();
  const source: RootSource =
    given !== undefined
      ? "input"
      : process.env["CREWHAUS_DATASETS_DIR"] !== undefined
        ? "env"
        : "default";
  const target = given ?? envRoot;
  let safe: SafePath;
  try {
    safe = resolveSafe(toolName, target);
  } catch (err) {
    if (err instanceof ToolPermissionError) {
      return fail(
        "refused",
        source === "env"
          ? `CREWHAUS_DATASETS_DIR points at "${renderGiven(target)}", which ${
              err.reason === undefined
                ? "resolves outside the workspace"
                : `is refused: ${err.reason}`
            } — this tool will not read or write a registry there`
          : err.message,
      );
    }
    throw err;
  }
  let exists = false;
  if (existsSync(safe.real)) {
    let isDir: boolean;
    try {
      isDir = statSync(safe.real).isDirectory();
    } catch {
      return fail("unreadable", `"${renderGiven(safe.rel)}" exists but could not be inspected`);
    }
    if (!isDir) {
      return fail("bad-input", `"${renderGiven(safe.rel)}" is not a directory`);
    }
    exists = true;
  }
  return { ok: true, value: { safe, rel: safe.rel === "" ? "." : safe.rel, source, exists } };
}

/**
 * A path under the registry root that resolves outside the workspace, or a
 * record that is not a regular file. Thrown by the registry
 * {@link openRegistry} returns, before the underlying registry touches it.
 */
export class DatasetPathRefused extends Error {
  override readonly name = "DatasetPathRefused";
}

/**
 * Resolve `<root>/<name>` — and `<root>/<name>/<version>.json` when a version
 * is given — the way the kernel will, links included, and throw
 * {@link DatasetPathRefused} unless each lands inside the workspace and the
 * record, if present, is a regular file. The name and version are checked
 * against the registry's OWN grammar first (its error, unchanged), so a name
 * the registry rejects is never resolved on disk.
 */
export function containDatasetPaths(root: RegistryRoot, name: string, version?: string): void {
  assertDatasetName(name);
  if (version !== undefined) assertDatasetVersion(version);
  const dirRel = joinRel(root.safe.rel, name);
  const dir = resolveContained(workspaceRoot(), dirRel);
  if (!dir.ok) {
    throw new DatasetPathRefused(
      dir.code === "escapes-root"
        ? `dataset "${renderGiven(name)}" is a symbolic link leading outside the workspace — refused, not read or written`
        : `dataset "${renderGiven(name)}" could not be resolved (${dir.code})`,
    );
  }
  if (version === undefined) return;
  const leaf = resolveContained(workspaceRoot(), joinRel(dirRel, `${version}.json`));
  if (!leaf.ok) {
    throw new DatasetPathRefused(
      leaf.code === "escapes-root"
        ? `the record for "${renderGiven(name)}@${renderGiven(version)}" is a symbolic link leading outside the workspace — refused, not read or written`
        : `the record for "${renderGiven(name)}@${renderGiven(version)}" could not be resolved (${leaf.code})`,
    );
  }
  const kind = probeKind(leaf.real);
  if (kind.ok && kind.kind !== "file") {
    // A FIFO here would block the registry's synchronous read for ever.
    throw new DatasetPathRefused(
      `the record for "${renderGiven(name)}@${renderGiven(version)}" is a ${kind.kind}, not a regular file — refused without opening it`,
    );
  }
}

/**
 * The registry implementation, pointed at a root that already passed the gate,
 * with every operation contained (see the module comment). The record layout,
 * grammar and immutability rule stay the registry's own.
 */
export function openRegistry(root: RegistryRoot): DatasetRegistry {
  const inner = createFileBackedRegistry({ rootDir: root.safe.real });
  return {
    async put(record, opts) {
      containDatasetPaths(root, record.name, record.version);
      return inner.put(record, opts);
    },
    get(name, version, split, opts) {
      containDatasetPaths(root, name, version);
      return inner.get(name, version, split, opts);
    },
    async getRecord(name, version) {
      containDatasetPaths(root, name, version);
      return inner.getRecord(name, version);
    },
    async list(name) {
      containDatasetPaths(root, name);
      return inner.list(name);
    },
    listDatasets: () => inner.listDatasets(),
  };
}

/**
 * Every version of `name`, oldest first under the registry's own natural-order
 * comparator (so `v2` sorts before `v10`). An invalid name comes back as a
 * refusal carrying the registry's own complaint, because the registry owns
 * that grammar.
 */
export async function listVersions(
  registry: DatasetRegistry,
  name: string,
): Promise<Loaded<string[]>> {
  try {
    const versions = await registry.list(name);
    return { ok: true, value: [...versions].sort(compareVersions) };
  } catch (err) {
    if (err instanceof DatasetPathRefused) return fail("refused", err.message);
    // `list` does two things that throw: the registry's name grammar, and a
    // readdir. Reporting an EACCES or an ENOTDIR as "your name was rejected"
    // sends an operator to fix a name that is fine — the two failures are
    // told apart by the registry's own error CLASS, never by matching text.
    if (err instanceof DatasetRegistryError) {
      return fail(
        "bad-input",
        `dataset name "${renderGiven(name)}" was rejected: ${errorMessage(err)}`,
      );
    }
    return fail(
      "unreadable",
      `the versions of "${renderGiven(name)}" could not be listed: ${errorMessage(err)}`,
    );
  }
}

/** Every dataset name under the root, sorted. */
export async function listDatasets(registry: DatasetRegistry): Promise<Loaded<string[]>> {
  try {
    const names = await registry.listDatasets();
    return { ok: true, value: [...names].sort() };
  } catch (err) {
    return fail("unreadable", `the registry root could not be listed: ${errorMessage(err)}`);
  }
}

/**
 * One version's record. A record that is absent, unreadable or not JSON are
 * three different answers and stay three different answers: an inspect that
 * reports a torn `v3.json` as "no such version" sends an operator looking for
 * a write that actually happened.
 */
export async function readRecord(
  registry: DatasetRegistry,
  name: string,
  version: string,
): Promise<Loaded<DatasetRecord>> {
  try {
    return { ok: true, value: await registry.getRecord(name, version) };
  } catch (err) {
    if (err instanceof DatasetPathRefused) return fail("refused", err.message);
    const message = errorMessage(err);
    if (/not found/i.test(message)) {
      return fail(
        "missing",
        `dataset "${renderGiven(name)}@${renderGiven(version)}" is not in this registry`,
      );
    }
    // `getRecord` JSON.parses the file, so a torn or hand-edited record
    // arrives here as a SyntaxError — which is not the same thing as absence.
    if (err instanceof SyntaxError) {
      return fail(
        "malformed",
        `record for "${renderGiven(name)}@${renderGiven(version)}" is on disk but is not valid JSON: ${message}`,
      );
    }
    return fail(
      "unreadable",
      `record for "${renderGiven(name)}@${renderGiven(version)}" could not be read: ${message}`,
    );
  }
}

/** The splits a record actually carries, in canonical order, tolerating a
 *  record whose `splits` key is absent entirely (hand-written, pre-registry).
 *  `splitsPresent` from dataset-ops assumes the key is there. */
export function presentSplits(record: DatasetRecord): DatasetSplit[] {
  const splits = record.splits ?? {};
  return (["train", "dev", "test", "holdout"] as const).filter((s) => splits[s] !== undefined);
}

/** The ids of a record's holdout rows: the rows no agent tool reads, lists
 *  or returns. Empty when the record has no holdout. */
export function holdoutIdsOf(record: DatasetRecord): Set<string> {
  return new Set(splitSamplesOf(record, "holdout").map((s) => s.id));
}

/**
 * The ids every version of a dataset keeps in its holdout, and the newest holdout's
 * rows. A holdout is cut into a new version, so the version it was cut from still
 * lists those cases in train or dev: this union is what no agent tool returns, from
 * any version. A version that cannot be read refuses (its holdout cannot be known).
 * `versions` in version order, oldest first.
 */
export async function heldOutAcross(
  registry: DatasetRegistry,
  name: string,
  versions: ReadonlyArray<string>,
): Promise<
  Loaded<{
    readonly ids: ReadonlySet<string>;
    readonly newest?: { readonly version: string; readonly rows: ReadonlyArray<Sample> };
  }>
> {
  const ids = new Set<string>();
  let newest: { version: string; rows: ReadonlyArray<Sample> } | undefined;
  for (const version of versions) {
    const record = await readRecord(registry, name, version);
    if (!record.ok) {
      return fail(
        record.code,
        `${record.message} — so which cases "${renderGiven(name)}" holds out cannot be known, and nothing is returned`,
      );
    }
    const rows = splitSamplesOf(record.value, "holdout");
    if (rows.length === 0) continue;
    newest = { version, rows };
    for (const s of rows) ids.add(s.id);
  }
  return { ok: true, value: { ids, ...(newest !== undefined ? { newest } : {}) } };
}

/** Every sample outside the holdout, canonical split order. */
export function samplesOutsideHoldout(record: DatasetRecord) {
  return presentSplits(record)
    .filter((s) => s !== "holdout")
    .flatMap((s) => [...splitSamplesOf(record, s)]);
}

/** A record's samples for one split, or `[]` when the split is absent. */
export function splitSamplesOf(record: DatasetRecord, split: DatasetSplit) {
  return record.splits?.[split] ?? [];
}

/** Every sample in the record, canonical split order. Used by the readers,
 *  which must see the whole record — a hygiene gate over a partial dataset
 *  misreports (PII in the holdout is still a leak). */
export function allSamplesOf(record: DatasetRecord) {
  return presentSplits(record).flatMap((s) => [...splitSamplesOf(record, s)]);
}

/** id → the split it currently sits in. The ground truth a stable re-put
 *  carries forward: what actually happened last time, not what a hash says
 *  should have happened. The holdout is left out: its rows are carried as
 *  they are, never assigned, listed or reported (see `planSplits`). */
export function assignmentOf(record: DatasetRecord): Map<string, DatasetSplit> {
  const out = new Map<string, DatasetSplit>();
  for (const split of presentSplits(record)) {
    if (split === "holdout") continue;
    for (const s of splitSamplesOf(record, split)) out.set(s.id, split);
  }
  return out;
}
