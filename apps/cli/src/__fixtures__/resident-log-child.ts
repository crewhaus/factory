/**
 * A process that opens Home's log under `argv[2]` and sends its output there after its
 * streams were already in use, then writes in every way a Home does and ends on an uncaught
 * error.
 */
import { spawnSync } from "node:child_process";
import { openResidentLog, outputIsDiscarded, sendOutputTo } from "../resident-log";

// In use before the output moves, as a command line that asks for a terminal has them.
const before = [process.stdout.isTTY, process.stderr.isTTY];
process.stdout.write("");

if (!outputIsDiscarded()) process.exit(3);
const log = openResidentLog(process.argv[2] as string);
if (!log.ok) process.exit(4);
if (!sendOutputTo(log.fd)) process.exit(5);

console.log("from console.log", before.length);
console.warn("from console.warn");
process.stdout.write("from stdout.write\n");
await new Promise<void>((done) => process.stderr.write("from stderr.write\n", () => done()));
spawnSync("sh", ["-c", "echo from a child; echo from a child, aside >&2"], { stdio: "inherit" });
throw new Error("from an uncaught error");
