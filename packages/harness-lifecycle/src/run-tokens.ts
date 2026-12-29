/**
 * A daemon's run bearer secrets and a harness's people records, and their removal from an
 * archived state directory. Both retire paths use it: `crewhaus retire` and the
 * `HarnessRetire` tool leave these files out of the state they keep in the archive, and
 * `crewhaus state backup` leaves them out of a backup. The copies its rehearsals ran in go
 * the same way.
 */
import { lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SESSION_ID_RE } from "@crewhaus/control-contract";
import { readTouchedSessions, touchedUndetermined } from "@crewhaus/control-records";

/**
 * A daemon's run bearer secrets, relative to the state directory. A daemon
 * makes each again at every start, so a restore loses nothing without them.
 */
export const RUN_TOKEN_FILES: readonly string[] = [
  "run/control-token",
  "run/gateway-jwt-secret",
  "run/mcp-token",
];

/**
 * Remove {@link RUN_TOKEN_FILES} from a state directory that is no longer
 * live (the copy `crewhaus retire` and the `HarnessRetire` tool keep in the
 * archive), so it holds no run token. A daemon makes each again at start.
 * Only a file under a real `run/` directory is removed (a link is removed,
 * never followed). Returns the removed paths, sorted.
 */
export function removeRunTokens(stateDir: string): string[] {
  const removed: string[] = [];
  for (const rel of RUN_TOKEN_FILES) {
    const parent = join(stateDir, dirname(rel));
    const path = join(stateDir, rel);
    try {
      if (!lstatSync(parent).isDirectory()) continue;
      const st = lstatSync(path);
      if (!st.isFile() && !st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    rmSync(path, { force: true });
    removed.push(rel);
  }
  return removed.sort();
}

/**
 * The copies a state directory's rehearsals run in, relative to it: one is there while a
 * rehearsal runs, or after one that was killed. None is part of what a harness keeps.
 */
export const REHEARSAL_COPIES_DIR = "rehearsal-work";

/**
 * Remove {@link REHEARSAL_COPIES_DIR} from a state directory that is no longer live. A link,
 * at its name or below it, is removed and never followed. Returns the names it held, sorted.
 *
 * First consumers: `crewhaus retire` and the `HarnessRetire` tool.
 */
export function removeRehearsalCopies(stateDir: string): string[] {
  const at = join(stateDir, REHEARSAL_COPIES_DIR);
  let names: string[];
  try {
    names = lstatSync(at).isDirectory() ? readdirSync(at).sort() : [REHEARSAL_COPIES_DIR];
  } catch {
    return [];
  }
  rmSync(at, { recursive: true, force: true });
  return names;
}

/**
 * The state directory's people records, relative to it: which conversations used a
 * person's profile, and the suggestions sealed to a person. Every file under each is left
 * out of a backup and of the state a retire keeps, unless the person includes them.
 */
export const PEOPLE_ARTIFACT_DIRS: readonly string[] = ["run/control/people"];

/** Whether every component of `rel` under `root` is a real directory: a link is never one. */
function realDirChain(root: string, rel: string): boolean {
  let at = root;
  for (const part of rel.split("/").filter((p) => p !== "")) {
    at = join(at, part);
    try {
      const st = lstatSync(at);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Every file and link under a real directory, relative to `root`; a link is never descended. */
function filesBelow(root: string, rel: string, out: string[]): void {
  if (!realDirChain(root, rel)) return;
  let names: string[];
  try {
    names = readdirSync(join(root, rel)).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const child = `${rel}/${name}`;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(join(root, child));
    } catch {
      continue;
    }
    if (st.isDirectory()) filesBelow(root, child, out);
    else if (st.isFile() || st.isSymbolicLink()) out.push(child);
  }
}

/** What {@link peopleArtifactsIn} found in a state directory. */
export type PeopleArtifacts = {
  /** Every people file, relative to the state directory, sorted. */
  readonly files: readonly string[];
  /** The conversations that used a person's profile, `sess_…`. */
  readonly sessions: ReadonlySet<string>;
  /**
   * The people records could not be read whole, so any conversation may have used a
   * profile: every conversation's files are among `files` then.
   */
  readonly undetermined: boolean;
};

/** The directories of a state directory that hold a conversation's files. */
const CONVERSATION_DIRS: readonly string[] = [
  "sessions",
  "sessions-index",
  "proofs",
  "tool-results",
];

/**
 * Every people file in a state directory: each file under {@link PEOPLE_ARTIFACT_DIRS}, and
 * each file of a conversation that used a person's profile (its session files, its summary,
 * its proof bundles and its runs' spilled tool results). When the people records cannot be
 * read whole, every conversation's files. Only real directories are read: a link is listed,
 * never followed. Reads only.
 */
export function peopleArtifactsIn(stateDir: string): PeopleArtifacts {
  const out: string[] = [];
  for (const dir of PEOPLE_ARTIFACT_DIRS) {
    filesBelow(stateDir, dir, out);
    // A link at the directory's own name is listed, so it is removed, never followed.
    if (realDirChain(stateDir, dirname(dir)) && isLink(join(stateDir, dir))) out.push(dir);
  }
  // The touched rows are under a real people directory, or not read at all.
  const peopleDirs = PEOPLE_ARTIFACT_DIRS.every(
    (dir) => realDirChain(stateDir, dir) || !present(join(stateDir, dir)),
  );
  const touched = peopleDirs
    ? readTouchedSessions(stateDir, { layout: "state" })
    : { sessions: [], runs: [], unread: 1, truncated: false };
  const undetermined = touchedUndetermined(touched);
  const sessions = new Set(touched.sessions.filter((id) => SESSION_ID_RE.test(id)));
  if (undetermined) {
    for (const dir of CONVERSATION_DIRS) {
      filesBelow(stateDir, dir, out);
      if (isLink(join(stateDir, dir))) out.push(dir);
    }
    return { files: [...new Set(out)].sort(), sessions, undetermined };
  }
  if (sessions.size > 0) {
    for (const parent of ["sessions", "sessions-index"]) {
      if (!realDirChain(stateDir, parent)) continue;
      for (const name of readdirSync(join(stateDir, parent)).sort()) {
        const dot = name.indexOf(".");
        if (dot < 0 || !sessions.has(name.slice(0, dot))) continue;
        const rel = `${parent}/${name}`;
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(join(stateDir, rel));
        } catch {
          continue;
        }
        if (st.isDirectory()) filesBelow(stateDir, rel, out);
        else if (st.isFile() || st.isSymbolicLink()) out.push(rel);
      }
    }
    if (realDirChain(stateDir, "proofs")) {
      for (const spec of readdirSync(join(stateDir, "proofs")).sort()) {
        for (const id of sessions) filesBelow(stateDir, `proofs/${spec}/${id}`, out);
      }
    }
  }
  for (const run of touched.runs) filesBelow(stateDir, `tool-results/${run}`, out);
  return { files: [...new Set(out)].sort(), sessions, undetermined };
}

/** Every people file in a state directory, relative to it, sorted ({@link peopleArtifactsIn}). */
export function peopleArtifactsOf(stateDir: string): string[] {
  return [...peopleArtifactsIn(stateDir).files];
}

/** The approvals file a state directory's session root keeps, relative to it. */
export const APPROVALS_FILE_REL = "sessions/approvals.jsonl";

/**
 * The approvals file's text without the requests of these conversations: every line whose
 * `sessionId` is one of them goes (what a request held, its tool input among it), and
 * every other line is kept as it was written.
 */
export function withoutSessionApprovals(text: string, sessions: ReadonlySet<string>): string {
  if (sessions.size === 0) return text;
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    if (line.trim() === "") return true;
    try {
      const value = JSON.parse(line) as Record<string, unknown> | null;
      return !(
        typeof value === "object" &&
        value !== null &&
        typeof value["sessionId"] === "string" &&
        sessions.has(value["sessionId"])
      );
    } catch {
      return true;
    }
  });
  return kept.join("\n");
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove every file {@link peopleArtifactsOf} names from a state directory that is no
 * longer live (the copy `crewhaus retire` and the `HarnessRetire` tool keep in the
 * archive), and the people directories it emptied. A link is removed, never followed; a
 * linked parent is never descended. Returns the removed paths, sorted.
 */
export function removePeopleArtifacts(stateDir: string): string[] {
  const found = peopleArtifactsIn(stateDir);
  const removed = [...found.files];
  for (const rel of removed) rmSync(join(stateDir, rel), { force: true });
  // The conversations' requests leave the approvals file this copy keeps, too.
  if (!found.undetermined && found.sessions.size > 0 && realDirChain(stateDir, "sessions")) {
    const at = join(stateDir, APPROVALS_FILE_REL);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(at);
    } catch {
      st = undefined;
    }
    if (st?.isFile() === true) {
      const text = readFileSync(at, "utf8");
      const kept = withoutSessionApprovals(text, found.sessions);
      if (kept !== text) writeFileSync(at, kept, { mode: 0o600 });
    }
  }
  for (const dir of PEOPLE_ARTIFACT_DIRS) {
    if (realDirChain(stateDir, dir)) rmSync(join(stateDir, dir), { recursive: true, force: true });
  }
  return removed;
}
