/**
 * Who is signed in, asked until Home says. A check that failed is no answer: nobody's draft is
 * shown until one succeeds, and what is typed meanwhile is kept only in the page. So it is
 * asked again, sooner at first and then twice a minute, and at once when there is reason to
 * think Home answers again ({@link createPersonWatch}'s `nudge`).
 *
 * No DOM and no clock of its own: the app gives it both, and so does a test.
 */

/** How long to wait before each further check; the last one repeats. */
export const AGAIN_MS = Object.freeze([1_000, 3_000, 10_000, 30_000]);

/**
 * `ask()` answers the person's id, or null when Home did not say. `wait(fn, ms)` answers what
 * `stop` takes.
 */
export function createPersonWatch({
  ask,
  wait = (fn, ms) => setTimeout(fn, ms),
  stop = (id) => clearTimeout(id),
}) {
  let timer = null;
  let tries = 0;
  let paused = false;
  let waiting = [];
  const again = () => {
    if (timer !== null || paused) return;
    timer = wait(
      () => {
        timer = null;
        void look();
      },
      AGAIN_MS[Math.min(tries, AGAIN_MS.length - 1)],
    );
    tries += 1;
  };
  const drop = () => {
    if (timer !== null) stop(timer);
    timer = null;
  };
  const look = async () => {
    const who = await ask();
    if (who === null) {
      again();
      return null;
    }
    drop();
    tries = 0;
    const told = waiting;
    waiting = [];
    for (const tell of told) tell(who);
    return who;
  };
  return {
    /** Ask now. Null when Home did not say, and then it is asked again on its own. */
    check() {
      paused = false;
      drop();
      tries = 0;
      return look();
    },
    /** The person, once Home says. */
    known: () =>
      new Promise((tell) => {
        waiting.push(tell);
      }),
    /** Home may answer again: a check that waits for its turn is made now. */
    nudge() {
      if (timer === null) return;
      drop();
      tries = 0;
      void look();
    },
    /** Nobody is signed in: asking would only ask them to. The next `check` goes on. */
    pause() {
      paused = true;
      drop();
    },
  };
}
