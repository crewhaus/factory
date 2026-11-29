/**
 * `@crewhaus/session-store/erasure`: removing what a conversation left, for good, driven
 * only by an erasure. {@link purgeSummaries} removes session summaries, on a grant the
 * knowledge erasure minted, whose scope is this `.crewhaus` directory and that names every
 * session. {@link purgeSessions} removes the conversations themselves (their session files,
 * proof bundles, spilled tool results and approval requests), on a grant the person erasure
 * built. Each path is resolved inside its directory before it is unlinked, and a re-run
 * finds nothing.
 */
import { lstatSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { classifyRunId } from "@crewhaus/control-contract";
import { type ErasureGrant, erasureTargets } from "@crewhaus/control-contract/knowledge";
import { CrewhausError } from "@crewhaus/errors";
import { resolveContained } from "@crewhaus/tool-safety/fs";
import { evictSessionApprovals } from "./approvals/decide";
import { SESSIONS_INDEX_DIRNAME, SESSION_ID_RE } from "./index";

export class SessionErasureError extends CrewhausError {
  override readonly name = "SessionErasureError";
  constructor(message: string, cause?: unknown) {
    super("config", message, cause);
  }
}

function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Where one summary is, inside `crewhausDir`; `undefined` when there is none. */
function summaryAt(crewhausDir: string, id: string): string | undefined {
  const rel = join(SESSIONS_INDEX_DIRNAME, `${id}.json`);
  const at = resolveContained(crewhausDir, rel, { followLeaf: false });
  if (!at.ok) {
    if (at.code === "not-found") return undefined;
    throw new SessionErasureError(`refusing to erase the summary ${rel}: ${at.reason}`);
  }
  try {
    if (lstatSync(at.real).isDirectory()) {
      throw new SessionErasureError(`refusing to erase the summary ${rel}: it is a directory`);
    }
    return at.real;
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Which of these sessions have a summary. Reads only. */
export function summariesOf(crewhausDir: string, ids: readonly string[]): readonly string[] {
  const root = resolve(crewhausDir);
  return ids.filter((id) => SESSION_ID_RE.test(id) && summaryAt(root, id) !== undefined);
}

/** Remove these sessions' summaries. Answers how many there were. */
export async function purgeSummaries(
  crewhausDir: string,
  ids: readonly string[],
  grant: ErasureGrant,
): Promise<number> {
  const root = resolve(crewhausDir);
  const targets = erasureTargets(grant, {
    store: "summaries",
    sameRoot: (given) => sameDir(given, root),
  });
  if (targets === undefined) {
    throw new SessionErasureError("this erasure does not cover these session summaries");
  }
  for (const id of ids) {
    if (!SESSION_ID_RE.test(id) || !targets.has(id)) {
      throw new SessionErasureError("this erasure does not name every session it was given");
    }
  }
  let removed = 0;
  for (const id of new Set(ids)) {
    const real = summaryAt(root, id);
    if (real === undefined) continue;
    unlinkSync(real);
    removed += 1;
  }
  return removed;
}

/**
 * A run id as the tool-result store names a run's spill directory: `run_` and a lowercase
 * word. Other run families (graph, workflow, federation, short ids) spill nothing there.
 */
const RUN_DIR_RE = /^run_[0-9a-z]{8,26}$/;

/** A run id an erasure can name: one of the families the control contract classifies. */
function isNamedRun(id: string): boolean {
  return classifyRunId(id).family !== "unknown";
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** What one conversation left in a session root and in its harness's state directory. */
export type SessionFiles = {
  /** `<id>.json`, `.jsonl`, `.events.jsonl` and any other `<id>.` file, in the session root. */
  readonly files: readonly string[];
  /**
   * Directories that are the conversation's alone, relative to the state directory: its
   * proof bundles and its runs' spills.
   */
  readonly dirs: readonly string[];
};

function isRealDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The files these conversations left: under the session root, every entry named `<id>.`,
 * and in the harness's state directory (`stateDir`, the session root's parent by default)
 * each one's proof bundles and the spilled tool results of `runs`. Reads only; a link is
 * listed, never followed, and a linked directory is never descended.
 */
export function sessionFilesOf(
  sessionRoot: string,
  ids: readonly string[],
  runs: readonly string[] = [],
  stateDir?: string,
): SessionFiles {
  const root = resolve(sessionRoot);
  const crewhaus = resolve(stateDir ?? dirname(root));
  const wanted = new Set(ids.filter((id) => SESSION_ID_RE.test(id)));
  const files: string[] = [];
  const dirs: string[] = [];
  if (wanted.size > 0 && isRealDir(root)) {
    for (const name of readdirSync(root).sort()) {
      const dot = name.indexOf(".");
      if (dot < 0 || !wanted.has(name.slice(0, dot))) continue;
      try {
        const st = lstatSync(join(root, name));
        if (st.isFile() || st.isSymbolicLink()) files.push(name);
      } catch {
        // Gone already.
      }
    }
  }
  const proofs = join(crewhaus, "proofs");
  if (wanted.size > 0 && isRealDir(proofs)) {
    for (const spec of readdirSync(proofs).sort()) {
      if (!isRealDir(join(proofs, spec))) continue;
      for (const id of wanted) {
        if (isRealDir(join(proofs, spec, id))) dirs.push(join("proofs", spec, id));
      }
    }
  }
  const spills = join(crewhaus, "tool-results");
  if (isRealDir(spills)) {
    for (const run of [...new Set(runs)].sort()) {
      if (RUN_DIR_RE.test(run) && isRealDir(join(spills, run)))
        dirs.push(join("tool-results", run));
    }
  }
  return { files, dirs };
}

/**
 * Remove what these conversations left: their session files, their proof bundles, their
 * runs' spilled tool results, and their requests in the approvals file (each leaving a
 * content-free decision-log line, `evict` with reason `erased`). It acts only on a grant
 * whose `sessions` scope is this session root and names every id (and every run), and
 * removes the approval requests only when the grant's `rendezvous` scope names them too.
 * Every name is derived from a validated id; a re-run finds nothing. A run id of any
 * family the control contract classifies may be named; only a run whose id the tool-result
 * store uses has a spill directory to remove. A session root that does not exist holds
 * nothing to remove. Answers what it removed, by count.
 *
 * First consumer: the person erasure.
 */
export async function purgeSessions(
  sessionRoot: string,
  ids: readonly string[],
  grant: ErasureGrant,
  options: {
    readonly runs?: readonly string[];
    readonly now?: () => Date;
    /** The harness's state directory, for proof bundles and spills; the root's parent by default. */
    readonly stateDir?: string;
  } = {},
): Promise<{ readonly files: number; readonly dirs: number; readonly approvals: number }> {
  const root = resolve(sessionRoot);
  const absent = !present(root);
  const targets = erasureTargets(grant, {
    store: "sessions",
    sameRoot: (g) => sameDir(g, root) || (absent && resolve(g) === root),
  });
  if (targets === undefined) {
    throw new SessionErasureError("this erasure does not cover these sessions");
  }
  const runs = options.runs ?? [];
  for (const id of ids) {
    if (!SESSION_ID_RE.test(id) || !targets.has(id)) {
      throw new SessionErasureError("this erasure does not name every session it was given");
    }
  }
  for (const id of runs) {
    if (!isNamedRun(id) || !targets.has(id)) {
      throw new SessionErasureError("this erasure does not name every run it was given");
    }
  }
  const crewhaus = resolve(options.stateDir ?? dirname(root));
  if (absent) {
    // No session root: no session file and no request. A run's spills may still be there.
    const left = sessionFilesOf(root, [], runs, crewhaus);
    for (const rel of left.dirs) {
      if (isRealDir(join(crewhaus, rel)))
        rmSync(join(crewhaus, rel), { recursive: true, force: true });
    }
    return { files: 0, dirs: left.dirs.length, approvals: 0 };
  }
  const rendezvous = erasureTargets(grant, {
    store: "rendezvous",
    sameRoot: (g) => sameDir(g, root),
  });
  let approvals = 0;
  if (rendezvous !== undefined) {
    if (ids.some((id) => !rendezvous.has(id))) {
      throw new SessionErasureError("this erasure does not name every session's requests");
    }
    approvals = (await evictSessionApprovals(root, ids, options.now ?? (() => new Date()))).evicted
      .length;
  }
  const left = sessionFilesOf(root, ids, runs, crewhaus);
  for (const name of left.files) {
    const at = resolveContained(root, name, { followLeaf: false });
    if (at.ok) unlinkSync(at.real);
  }
  for (const rel of left.dirs) {
    // Each directory was checked real, under a real parent, by name: a link is never followed.
    if (isRealDir(join(crewhaus, rel)))
      rmSync(join(crewhaus, rel), { recursive: true, force: true });
  }
  return { files: left.files.length, dirs: left.dirs.length, approvals };
}
