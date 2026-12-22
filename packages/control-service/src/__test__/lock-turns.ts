/**
 * Callers taking turns on one control lock: run as a child `bun` process by
 * `file-lock-turns.test.ts`, never imported.
 *
 * Arguments: the lock, the tally file, how many callers, how many turns each. It writes
 * "ready", waits for its stdin to end, so that both processes start together, and prints
 * what happened as one JSON line. Each turn adds one to the tally by reading it and writing
 * it back, so two holders at once would lose a turn. The tally is one open file: only the
 * lock's own name is created and deleted.
 */
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { withControlLock } from "@crewhaus/control-records";

const [lockPath, tallyPath, callers, turns] = process.argv.slice(2);
if (lockPath === undefined || tallyPath === undefined) throw new Error("no lock or no tally");

const tally = openSync(tallyPath, "r+");
const seen = Buffer.alloc(8);
const failures: string[] = [];
let done = 0;
let handovers = 0;

/** One turn: count up, and note whether the other process had the turn before. */
async function turn(): Promise<void> {
  readSync(tally, seen, 0, 8, 0);
  if (seen.readUInt32LE(4) !== process.pid) handovers += 1;
  seen.writeUInt32LE(seen.readUInt32LE(0) + 1, 0);
  seen.writeUInt32LE(process.pid, 4);
  await Promise.resolve();
  writeSync(tally, seen, 0, 8, 0);
  done += 1;
}

async function caller(): Promise<void> {
  for (let i = 0; i < Number(turns); i++) {
    try {
      // Turns are not handed out in order, so a caller may wait long. A refusal of the
      // system is not a wait: it ends the caller's turn after two seconds at most. Each turn
      // is over in a moment, so a lock old enough to be stolen is one a release left behind.
      await withControlLock(lockPath as string, turn, {
        waitMs: 90_000,
        pollMs: 2,
        onWarn: (message) => failures.push(message),
      });
    } catch (err) {
      failures.push(String(err));
    }
  }
}

process.stdout.write("ready\n");
await Bun.stdin.text();
await Promise.all(Array.from({ length: Number(callers) }, caller));
closeSync(tally);
process.stdout.write(`${JSON.stringify({ done, handovers, failures })}\n`);
