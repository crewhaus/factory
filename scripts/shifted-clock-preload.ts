/**
 * A preload that runs a Bun process with its clock `SHIFT_DAYS` days ahead, so a test that
 * will fail on a later date fails today. Use it through the environment, which the
 * processes a test starts inherit:
 *
 *   SHIFT_DAYS=45 BUN_OPTIONS="--preload=$PWD/scripts/shifted-clock-preload.ts" bun test packages/<name>/src
 *
 * `Date.now()`, `new Date()` and `Date()` move; a date made from a value does not. Every
 * Bun process started through `Bun.spawn`, `Bun.spawnSync` or `node:child_process` gets the
 * same clock, also when the caller gives it an environment of its own. A caller that sets
 * `SHIFT_DAYS` itself decides for that process.
 *
 * A file's times move too where they are read or set through `fs.promises`.
 *
 * What stays on the real clock: file times through every other call (`statSync`,
 * `utimesSync`, `FileHandle.stat`), because Bun binds a named import from `node:fs` before a
 * preload can replace it; `performance`; workers; `git` and every other program that is not
 * Bun; and a `Bun.$` command given its own `.env()`. So a file just written looks
 * `SHIFT_DAYS` old to a synchronous reader, one dated with `utimesSync` looks `SHIFT_DAYS`
 * newer to an asynchronous one, and a test about either can fail although no date in it has
 * expired.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const DAY_MS = 86_400_000;
const LOADED = Symbol.for("crewhaus.shifted-clock");

type Env = Record<string, string | undefined>;
type Options = { env?: Env | null };
// biome-ignore lint/suspicious/noExplicitAny: the wrapped functions keep whatever signature they have.
type AnyFunction = (...args: any[]) => unknown;

const isOptions = (value: unknown): value is Options =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function shiftedDate(Real: DateConstructor, offset: number): DateConstructor {
  const realNow = Real.now.bind(Real);
  const Shifted = function (this: unknown, ...args: unknown[]) {
    const now = realNow() + offset;
    if (new.target === undefined) return new Real(now).toString();
    return Reflect.construct(Real, args.length === 0 ? [now] : args, new.target);
  } as unknown as DateConstructor;
  // The statics, the name and the length, and the one prototype, so `instanceof` and
  // `constructor` answer as they do for the real one.
  Object.defineProperties(Shifted, Object.getOwnPropertyDescriptors(Real));
  Shifted.now = () => realNow() + offset;
  Real.prototype.constructor = Shifted;
  return Shifted;
}

/** Put the file times that `fs.promises` reads and sets on the moved clock. */
function shiftFileTimes(offset: number): void {
  const files = fs.promises as unknown as Record<string, AnyFunction>;
  for (const name of ["stat", "lstat"]) {
    const real = files[name] as AnyFunction;
    files[name] = async (...args) => {
      const stats = (await real(...args)) as Record<string, number | bigint | undefined>;
      for (const time of ["atime", "mtime", "ctime", "birthtime"]) {
        // The `Date` of each is made from its `Ms` when it is read. Only bigint stats have `Ns`.
        const ms = stats[`${time}Ms`];
        const ns = stats[`${time}Ns`];
        if (typeof ms === "number") stats[`${time}Ms`] = ms + offset;
        if (typeof ms === "bigint") stats[`${time}Ms`] = ms + BigInt(offset);
        if (typeof ns === "bigint") stats[`${time}Ns`] = ns + BigInt(offset) * 1_000_000n;
      }
      return stats;
    };
  }
  // Seconds, as a number or a string, or a date.
  const back = (time: number | string | Date) =>
    time instanceof Date ? new Date(time.getTime() - offset) : Number(time) - offset / 1000;
  for (const name of ["utimes", "lutimes"]) {
    const real = files[name] as AnyFunction;
    files[name] = (path, atime, mtime) => real(path, back(atime), back(mtime));
  }
}

/** Give every process this one starts the same preload and the same shift. */
function carryToChildren(word: string, shift: string): void {
  const startup: Env = { ...process.env };
  const carry = (env: Env): Env => {
    const words = (env["BUN_OPTIONS"] ?? "").split(/\s+/).filter((w) => w !== "");
    if (!words.includes(word)) words.push(word);
    return { SHIFT_DAYS: shift, ...env, BUN_OPTIONS: words.join(" ") };
  };
  const inherited =
    startup["SHIFT_DAYS"] === shift && (startup["BUN_OPTIONS"] ?? "").split(/\s+/).includes(word);
  // Without an `env`, Bun hands a child the environment this process started with.
  const withEnv = <T extends Options>(options: T): T =>
    options.env == null && inherited ? options : { ...options, env: carry(options.env ?? startup) };

  // `Bun.$` reads this process's environment as it is now.
  Object.assign(process.env, carry(process.env));

  const bun = Bun as unknown as Record<"spawn" | "spawnSync", AnyFunction>;
  for (const name of ["spawn", "spawnSync"] as const) {
    const real = bun[name];
    // Either (command, options?) or one object that holds both.
    bun[name] = (first, options) =>
      Array.isArray(first) ? real(first, withEnv(options ?? {})) : real(withEnv(first));
  }

  // (file, args?, options?, callback?), where any of the last three may be missing.
  const wrapNode =
    (real: AnyFunction): AnyFunction =>
    (file, ...given) => {
      const rest = given.filter((arg) => arg != null);
      const at = rest.findIndex(isOptions);
      if (at >= 0) rest[at] = withEnv(rest[at]);
      else rest.splice(typeof rest.at(-1) === "function" ? -1 : rest.length, 0, withEnv({}));
      return real(file, ...rest);
    };
  const node = childProcess as unknown as Record<string, AnyFunction>;
  for (const name of [
    "spawn",
    "spawnSync",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
    "fork",
  ]) {
    const real = node[name] as AnyFunction & { [promisify.custom]?: AnyFunction };
    const promised = real[promisify.custom];
    node[name] = wrapNode(real);
    if (promised !== undefined) {
      Object.defineProperty(node[name], promisify.custom, { value: wrapNode(promised) });
    }
  }
  syncBuiltinESMExports();
}

const once = globalThis as { [LOADED]?: true };
if (once[LOADED] === undefined) {
  once[LOADED] = true;
  const shift = process.env["SHIFT_DAYS"] ?? "";
  const offset = shift.trim() === "" ? Number.NaN : Math.round(Number(shift) * DAY_MS);
  if (Number.isNaN(new Date(Date.now() + offset).getTime())) {
    throw new Error(`SHIFT_DAYS must be a number of days, not ${JSON.stringify(shift)}`);
  }
  if (/\s/.test(import.meta.path)) {
    // BUN_OPTIONS is split at spaces and has no way to quote one.
    throw new Error(`the shifted clock cannot run from a path with a space: ${import.meta.path}`);
  }
  globalThis.Date = shiftedDate(Date, offset);
  shiftFileTimes(offset);
  carryToChildren(`--preload=${import.meta.path}`, shift);
}
