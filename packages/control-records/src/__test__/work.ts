/**
 * How much work a job does, counted, so that the answer is the same on every machine and however busy
 * it is: every step of a loop or a spread over an array, a map or a set; for a call that searches,
 * copies, sorts or joins an array, what the array holds; for a search through a text, its length; for
 * a list of an object's keys, how many there are; and what an object or array holds that a map is given for
 * the first time, which is where a copy ends up.
 */
export type Job = () => unknown;

// biome-ignore lint/suspicious/noExplicitAny: it stands in for the engine's own functions.
type Fn = (this: any, ...args: any[]) => any;

const OF_ARRAYS =
  "at concat copyWithin every fill filter find findIndex findLast findLastIndex flat flatMap forEach includes indexOf join lastIndexOf map reduce reduceRight reverse shift slice some sort splice toReversed toSorted toSpliced unshift with";
const OF_TEXTS = "includes indexOf lastIndexOf match matchAll replace replaceAll search split";
const OF_OBJECTS = "assign entries fromEntries getOwnPropertyNames keys values";

export async function workOf(job: Job): Promise<number> {
  const keysOf = Object.keys;
  const define = Object.defineProperty;
  const seen = new WeakSet<object>();
  const undo: Array<() => void> = [];
  let steps = 0;
  const held = (value: unknown): number => {
    if (typeof value === "string") return value.length;
    if (typeof value !== "object" || value === null || seen.has(value)) return 0;
    seen.add(value);
    if (Array.isArray(value)) return value.length;
    return value instanceof Map || value instanceof Set ? value.size : keysOf(value).length;
  };
  const patch = (on: object, name: string, counted: (was: Fn) => Fn): void => {
    const was = Object.getOwnPropertyDescriptor(on, name) as PropertyDescriptor;
    define(on, name, { ...was, value: counted(was.value) });
    undo[undo.length] = () => void define(on, name, was);
  };
  const loops = [[].values(), new Map().entries(), new Set().values()];
  for (const each of loops.map((loop) => Object.getPrototypeOf(loop) as object)) {
    patch(
      each,
      "next",
      (was) =>
        function (...args) {
          steps += 1;
          return was.apply(this, args);
        },
    );
  }
  for (const name of OF_ARRAYS.split(" ")) {
    patch(
      Array.prototype,
      name,
      (was) =>
        function (...args) {
          steps += name === "at" ? 1 : 1 + (this as unknown[]).length;
          const out = was.apply(this, args);
          if (name === "join") steps += (out as string).length;
          return out;
        },
    );
  }
  for (const name of OF_TEXTS.split(" ")) {
    patch(
      String.prototype,
      name,
      (was) =>
        function (...args) {
          steps += 1 + (this as string).length;
          return was.apply(this, args);
        },
    );
  }
  for (const name of OF_OBJECTS.split(" ")) {
    patch(
      Object,
      name,
      (was) =>
        function (...args) {
          const out = was.apply(this, args);
          steps += 1 + (Array.isArray(out) ? out.length : keysOf(out).length);
          return out;
        },
    );
  }
  patch(
    Map.prototype,
    "set",
    (was) =>
      function (...args) {
        steps += 1 + held(args[1]);
        return was.apply(this, args);
      },
  );
  try {
    await job();
    return steps;
  } finally {
    for (let i = 0; i < undo.length; i += 1) undo[i]?.();
  }
}

/** A job four times the size does four times the work when it costs what its size is. */
export const IN_PROPORTION = 5;

/**
 * How many times the work a job does at four times its size: 4 at most when it costs what its size is,
 * and about 16 when each part of it costs what the parts before it hold. `jobOf` makes what the job
 * needs, which is not counted.
 */
export async function growth(
  jobOf: (size: number) => Job | Promise<Job>,
  size: number,
): Promise<number> {
  const once = await workOf(await jobOf(size));
  return (await workOf(await jobOf(4 * size))) / once;
}
