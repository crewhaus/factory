/**
 * One deadline over many awaited steps, and over the work between them. A step that does not answer is left behind when the
 * signal aborts, so no port, however it treats the signal it was given, can hold its caller.
 */

/**
 * What each signal is listened to through, kept as long as the signal. Bun 1.3.14 never aborts
 * an `AbortSignal.timeout` whose listeners were added and removed many times, as a listener a
 * step does, so a signal is given one listener that stays.
 */
const listened = new WeakMap<AbortSignal, AbortSignal>();

function listenedTo(signal: AbortSignal): AbortSignal {
  let through = listened.get(signal);
  if (through === undefined) {
    through = AbortSignal.any([signal]);
    listened.set(signal, through);
  }
  return through;
}

/**
 * `run`'s answer, or `late()` when `signal` aborts first. Once the signal has aborted the
 * answer is always `late()`, whatever the step said on its way out; a step left behind is
 * listened to, so its failure is never unhandled.
 */
export async function withinSignal<T, L>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
  late: () => L,
): Promise<T | L> {
  if (signal === undefined) return run();
  if (signal.aborted) return late();
  const through = listenedTo(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    through.addEventListener("abort", onAbort, { once: true });
  });
  const step = run();
  step.catch(() => undefined);
  try {
    const first = await Promise.race([step.then((value) => ({ value })), aborted]);
    return first === "aborted" || signal.aborted ? late() : first.value;
  } catch (err) {
    if (signal.aborted) return late();
    throw err;
  } finally {
    if (onAbort !== undefined) through.removeEventListener("abort", onAbort);
  }
}

/**
 * Let everything else that waits run once: a timer that is due, a caller that aborts, Home's
 * other requests. A deadline's timer fires only when the event loop turns, so a loop that
 * asks whether it has passed takes a turn first.
 */
export function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
