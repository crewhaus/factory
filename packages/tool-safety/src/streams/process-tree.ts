import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { type RunToEndOptions, type RunToEndResult, runToEnd } from "./run-to-end";

/**
 * Signalling a child and every program that descends from it, on POSIX.
 *
 * A program can have a process group of its own, as `timeout` makes one. Its
 * parent does not depend on its group, so this goes by the parents, as the
 * system's table of processes gives them.
 *
 * That table is only a moment's picture, and a program can start another one
 * right after it. So everything found is stopped first (SIGSTOP) and the table
 * read again, until a reading finds nothing new: what is stopped starts
 * nothing. Then, from the bottom up, each gets the signal and SIGCONT to go on
 * and receive it, the child last. So a shell has its own signal waiting when
 * it goes on, and does not start its next command; and a program with a
 * process group of its own has gone on before its parent ends, which would
 * otherwise bring it a SIGHUP from the system.
 *
 * First the table, then the signal: while the child is stopped it is still the
 * parent, so nothing it started is lost. When there is no table at the first
 * signal, all that is stopped stays so and {@link endTree} asks again, until
 * the grace before SIGKILL is over. Whatever was stopped is always continued
 * or killed. When the system gives no list of processes, the child alone is
 * ended.
 *
 * A pid alone does not name a process for long, because the system gives it
 * out again. The child's own pid holds until it is reaped. Any other process
 * is signalled only when a table has just shown it under a parent that belongs
 * to the command, or with the start it had when it was found, or while it is
 * still stopped from then: what is stopped neither ends nor starts anything.
 *
 * Not reached: a program whose parent has ended, so that nothing of the
 * command is above it (`(cmd &)`, a daemon), and one that runs as another
 * user.
 */

export type Proc = {
  readonly pid: number;
  readonly ppid: number;
  /** When it began, as the system writes it; only ever compared with itself. */
  readonly start: string;
};

export type ProcTable = ReadonlyMap<number, Proc>;

export type ChildTree = {
  readonly pid: number;
  /** The child has not been reaped yet, so its pid can't be another process. */
  readonly unreaped: () => boolean;
  /** All that is known to belong to it, the child included, a parent before its children. */
  members: readonly Proc[];
  /** The child and its `members` are stopped, and wait for a table. */
  waiting: boolean;
};

/** How often a table is asked for before there is none. */
const TABLE_TRIES = 3;
/** Ends the walk over a command that starts programs faster than they are found. */
const MAX_WALKS = 50;
/** The waits before a table is asked for again: 50, 100, 200, 400 and 800 ms after the first signal. */
const FIRST_AGAIN_MS = [50, 50, 100, 200, 400];
/** The same after a SIGKILL that had none: after one, two and four seconds. */
const KILL_AGAIN_MS = [1_000, 1_000, 2_000];

/** What reading a process's file says when it has ended, or is not ours to look at. */
const NOT_THERE: ReadonlySet<unknown> = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM"]);

/** The table as Linux gives it. It throws when a process that is there can't be read. */
export function fromProc(root = "/proc"): ProcTable {
  const table = new Map<number, Proc>();
  // A `/proc` that counts processes differently from this one names strangers.
  if (readlinkSync(`${root}/self`) !== String(process.pid)) return table;
  for (const name of readdirSync(root)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`${root}/${name}/stat`, "latin1");
      // The name in parentheses can hold anything, a ")" too: read behind the last one.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const start = fields[19];
      if (start === undefined) continue;
      table.set(Number(name), { pid: Number(name), ppid: Number(fields[1]), start });
    } catch (err) {
      // No room for one more open file, say: the table would be short of it.
      if (!NOT_THERE.has((err as { code?: unknown }).code)) throw err;
    }
  }
  return table;
}

/** The system's listing of every process: pid, parent and start. */
const LISTING = ["/bin/ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "lstart="];
const LISTING_ENV = { LC_ALL: "C", TZ: "UTC" };
const LISTING_LIMIT_MS = 2_000;

/** Where `ps` may leave what it prints: the temp folder, then the system's own. */
const LISTING_FOLDERS = [undefined, "/tmp", "/var/tmp"];

type Listing = {
  readonly text: string;
  /** All of it: `ps` ended with code 0, and nothing it printed is known to be missing. */
  readonly whole: boolean;
  /** `ps` ended at its time limit or by a signal, so it is not started once more. */
  readonly stopped: boolean;
};

/** The listing by way of a file in `filesIn`; none when the folder has no room for it. */
function listedInFile(
  filesIn: string | undefined,
  run: (options: RunToEndOptions) => RunToEndResult,
): Listing {
  const ran = run({
    cmd: LISTING,
    cwd: "/",
    env: LISTING_ENV,
    timeoutMs: LISTING_LIMIT_MS,
    maxOutputBytes: 64 * 1024 * 1024,
    ...(filesIn === undefined ? {} : { filesIn }),
  });
  return {
    text: ran.stdout,
    whole: ran.exitCode === 0 && !ran.timedOut && !ran.truncated,
    stopped: ran.timedOut || ran.signal !== null,
  };
}

/**
 * The listing by way of a pipe, which needs no room on a disk. Bun can lose
 * what comes through one, all of it or nothing (see ./run-to-end), and a
 * listing without this process is none.
 */
function listedInPipe(): Listing {
  const ran = Bun.spawnSync(LISTING, {
    cwd: "/",
    env: LISTING_ENV,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: LISTING_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  return {
    text: ran.stdout.toString("latin1"),
    whole: ran.exitCode === 0 && ran.exitedDueToTimeout !== true,
    stopped: ran.exitedDueToTimeout === true || ran.signalCode !== undefined,
  };
}

/**
 * The table as `ps` gives it: from a file in the first folder that holds the
 * whole listing, and when none does, through a pipe. Empty when there is no
 * whole listing, which is one that this process is in.
 */
export function fromPs(
  run: (options: RunToEndOptions) => RunToEndResult = (options) => runToEnd(options),
  pipe: () => Listing = listedInPipe,
): ProcTable {
  const ways = [...LISTING_FOLDERS.map((folder) => () => listedInFile(folder, run)), pipe];
  for (const list of ways) {
    const { text, whole, stopped } = list();
    const table = whole ? parseListing(text) : new Map<number, Proc>();
    if (table.has(process.pid)) return table;
    // Another way would add its own wait to this one.
    if (stopped) break;
  }
  return new Map();
}

function parseListing(text: string): ProcTable {
  const table = new Map<number, Proc>();
  for (const line of text.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line);
    if (row === null) continue;
    const pid = Number(row[1]);
    table.set(pid, { pid, ppid: Number(row[2]), start: (row[3] as string).trimEnd() });
  }
  return table;
}

/**
 * Every process there is, or undefined when the system gives no table in
 * `tries` attempts. One that does not hold this process itself is none.
 */
export function readTable(
  readOnce: () => ProcTable = process.platform === "linux" ? () => fromProc() : () => fromPs(),
  tries = TABLE_TRIES,
): ProcTable | undefined {
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const table = readOnce();
      if (table.has(process.pid)) return table;
    } catch {
      // Not to be read just now.
    }
  }
  return undefined;
}

/** The table everything here goes by; a test puts another one in its place. */
export const processTable = {
  read: (tries?: number): ProcTable | undefined => readTable(undefined, tries),
};

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone, or not ours to signal.
  }
}

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code !== "ESRCH";
  }
}

/** `roots` and all below them, a parent before its children. */
function descent(table: ProcTable, roots: Iterable<Proc>): Set<Proc> {
  const children = new Map<number, Proc[]>();
  for (const proc of table.values()) {
    const siblings = children.get(proc.ppid);
    if (siblings === undefined) children.set(proc.ppid, [proc]);
    else siblings.push(proc);
  }
  const found = new Set<Proc>(roots);
  // A Set hands out what is added while it is walked.
  for (const proc of found) {
    for (const child of children.get(proc.pid) ?? []) found.add(child);
  }
  return found;
}

/**
 * Sends `signal` to each child that is not reaped, to what is left of its
 * `members`, and to every program that descends from either; the module
 * comment says how. `whole` says that a table showed all of them. Without one,
 * SIGTERM is not sent: all that was found stays stopped, and the caller asks
 * again. SIGKILL then goes to the children and to what is stopped. `members`
 * is what is known, for a later call. Synchronous, so that it works while the
 * host exits.
 */
export function signalTrees(
  trees: Iterable<ChildTree>,
  signal: "SIGTERM" | "SIGKILL",
  read: () => ProcTable | undefined = processTable.read,
): { readonly members: readonly Proc[]; readonly whole: boolean } {
  const held = new Set<number>();
  const known = new Map<number, Proc>();
  /** By this call, or by an earlier one and not continued since. */
  const stopped = new Set<number>();
  for (const tree of trees) {
    if (tree.unreaped()) held.add(tree.pid);
    for (const member of tree.members) {
      if (!exists(member.pid)) continue;
      known.set(member.pid, member);
      if (tree.waiting && member.pid !== tree.pid) stopped.add(member.pid);
    }
  }
  if (held.size === 0 && known.size === 0) return { members: [], whole: true };

  let whole = true;
  try {
    for (const pid of held) {
      stopped.add(pid);
      send(pid, "SIGSTOP");
    }
    for (let walk = 0; walk < MAX_WALKS; walk++) {
      const table = read();
      if (table === undefined) {
        whole = false;
        break;
      }
      for (const { pid, start } of [...known.values()]) {
        if (table.get(pid)?.start === start) continue;
        // It has ended. If its pid is another process by now, that one goes on.
        known.delete(pid);
        if (held.has(pid) || !stopped.delete(pid)) continue;
        if (table.has(pid)) send(pid, "SIGCONT");
      }
      const roots = new Set<Proc>();
      for (const pid of [...held, ...known.keys()]) {
        const proc = table.get(pid);
        if (proc !== undefined) roots.add(proc);
      }
      let found = false;
      for (const proc of descent(table, roots)) {
        if (known.has(proc.pid) && stopped.has(proc.pid)) continue;
        known.set(proc.pid, proc);
        found = true;
        if (stopped.has(proc.pid)) continue;
        stopped.add(proc.pid);
        send(proc.pid, "SIGSTOP");
      }
      if (!found) break;
    }
  } finally {
    if (whole || signal === "SIGKILL") {
      const all = [...new Set([...held, ...known.keys()])].filter((pid) => stopped.has(pid));
      for (const pid of all.reverse()) {
        send(pid, signal);
        send(pid, "SIGCONT");
      }
    }
  }
  return { members: [...known.values()], whole };
}

/** Timers that keep no host alive: one that exits ends the command itself. */
function later(run: () => void, ms: number): void {
  setTimeout(run, ms).unref?.();
}

/**
 * Ends `tree`: SIGTERM, and SIGKILL to what is left `killGraceMs` later. With
 * no table at the first signal everything stays stopped and the table is asked
 * for again; the grace counts from the SIGTERM then, and when there is no
 * table by the end of a first grace, the SIGKILL comes without one. A SIGKILL
 * without a table is repeated too, and then given up.
 */
export function endTree(
  tree: ChildTree,
  options: {
    readonly killGraceMs: number;
    /** After the SIGTERM, and after the first SIGKILL. */
    readonly onSent: (signal: "SIGTERM" | "SIGKILL") => void;
    /** Nothing more is sent. Until then the host's exit has to end the tree. */
    readonly onOver: () => void;
  },
): void {
  const { killGraceMs, onSent, onOver } = options;
  const begun = performance.now();
  /** A repeat makes one attempt at the table: it is the next attempt itself. */
  const signalTree = (signal: "SIGTERM" | "SIGKILL", tries?: number): boolean => {
    const { members, whole } = signalTrees([tree], signal, () => processTable.read(tries));
    tree.members = members;
    tree.waiting = signal === "SIGTERM" && !whole;
    return whole;
  };
  const kill = (waits: readonly number[], tries?: number): void => {
    const whole = signalTree("SIGKILL", tries);
    const [wait, ...rest] = waits;
    if (whole || wait === undefined) onOver();
    else later(() => kill(rest, 1), wait);
  };
  const killFirst = (): void => {
    kill(KILL_AGAIN_MS);
    onSent("SIGKILL");
  };
  const begin = (waits: readonly number[], tries?: number): void => {
    if (signalTree("SIGTERM", tries)) {
      later(killFirst, killGraceMs);
      onSent("SIGTERM");
      return;
    }
    const left = killGraceMs - (performance.now() - begun);
    const [wait, ...rest] = waits;
    if (wait !== undefined && wait < left) later(() => begin(rest, 1), wait);
    else if (left > 0) later(killFirst, left);
    else killFirst();
  };
  begin(FIRST_AGAIN_MS);
}
