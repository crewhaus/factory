/**
 * The table of `told-once.ts` with a `node:fs` that answers as Windows does: whatever lies
 * below something that cannot be entered (a file, a link that leads nowhere, a folder that is
 * shut) is missing. `told-once.test.ts` runs this file in a process of its own, because the
 * replaced module would stay for every other test file.
 */
import { expect, mock, test } from "bun:test";
import * as ns from "node:fs";
import { dirname } from "node:path";

const real = { ...ns };
let missing = 0;

const entered = (path: string): boolean => {
  try {
    if (!real.statSync(path).isDirectory()) return false;
    real.accessSync(path, real.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const belowWhatCannotBeEntered = (path: string): boolean => {
  const up = dirname(path);
  return up !== path && (!entered(up) || belowWhatCannotBeEntered(up));
};

type Call = (path: unknown, ...rest: unknown[]) => unknown;
const asWindows = (call: Call): Call => {
  return (path, ...rest) => {
    try {
      return call(path, ...rest);
    } catch (err) {
      const { code } = err as { code?: unknown };
      if (code === "ENOENT" || typeof path !== "string" || !belowWhatCannotBeEntered(path)) {
        throw err;
      }
      missing += 1;
      throw Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), {
        code: "ENOENT",
      });
    }
  };
};
const replaced = Object.fromEntries(
  (["accessSync", "lstatSync", "openSync", "readFileSync", "readdirSync", "statSync"] as const).map(
    (name) => [name, asWindows(real[name] as unknown as Call)],
  ),
);
const realpathSync = Object.assign(asWindows(real.realpathSync as unknown as Call), {
  native: asWindows(real.realpathSync.native as unknown as Call),
});
const hooked = { ...real, ...replaced, realpathSync };
mock.module("node:fs", () => ({ ...hooked, default: hooked }));

test("the table, as Windows answers", async () => {
  const { toldOnce } = await import("./told-once");
  const rows = await toldOnce();
  expect(missing).toBeGreaterThan(0);
  console.log(`TOLD_ONCE=${JSON.stringify(rows)}`);
}, 120_000); // a Home that ticks over a hundred times
