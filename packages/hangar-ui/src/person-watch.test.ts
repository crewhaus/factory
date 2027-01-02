/**
 * Asking who is signed in until Home says: a check that failed is made again on its own, later
 * each time, at once when Home may be back, and never while nobody is signed in.
 */
import { describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { AGAIN_MS, createPersonWatch } from "../assets/js/person-watch.js";

/** A watch over a Home that answers from `answers`, with a clock the test moves. */
function watching(answers: (string | null)[]) {
  const timers: { fn: () => void; ms: number }[] = [];
  let asked = 0;
  const watch = createPersonWatch({
    ask: async () => {
      asked += 1;
      return answers.shift() ?? null;
    },
    wait: (fn: () => void, ms: number) => {
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    },
    stop: (timer: { fn: () => void; ms: number }) => void timers.splice(timers.indexOf(timer), 1),
  });
  const settled = () => new Promise((done) => setImmediate(done));
  return {
    watch,
    waits: () => timers.map(({ ms }) => ms),
    asked: () => asked,
    async pass() {
      timers.shift()?.fn();
      await settled();
    },
    settled,
  };
}

describe("who is signed in", () => {
  test("one answer is enough: nothing is asked again", async () => {
    const { watch, waits } = watching(["prn_ana"]);
    expect(await watch.check()).toBe("prn_ana");
    expect(waits()).toEqual([]);
  });

  test("a check that failed is made again until Home says, and then it is told", async () => {
    const at = watching([null, null, null, null, null, null, "prn_ben"]);
    expect(await at.watch.check()).toBeNull();
    let who: string | null = null;
    void at.watch.known().then((id: string) => {
      who = id;
    });
    const waited: number[] = [];
    while (who === null && waited.length < 20) {
      waited.push(at.waits()[0] as number);
      expect(at.waits()).toHaveLength(1);
      await at.pass();
    }
    expect(who as string | null).toBe("prn_ben");
    expect(waited).toEqual([...AGAIN_MS, AGAIN_MS.at(-1), AGAIN_MS.at(-1)]);
    expect(at.waits()).toEqual([]);
  });

  test("when Home may be back it is asked at once; when it is known, nothing is", async () => {
    const at = watching([null, null, "prn_ana"]);
    await at.watch.check();
    at.watch.nudge();
    await at.settled();
    expect(at.asked()).toBe(2);
    at.watch.nudge();
    await at.settled();
    at.watch.nudge();
    await at.settled();
    expect([at.asked(), at.waits()]).toEqual([3, []]);
  });

  test("while a sign-in is on screen nothing is asked; the next check goes on", async () => {
    const at = watching([null, null, "prn_ana"]);
    const first = at.watch.check();
    at.watch.pause();
    await first;
    expect(at.waits()).toEqual([]);
    expect(await at.watch.check()).toBeNull();
    expect(at.waits()).toEqual([AGAIN_MS[0]]);
    await at.pass();
    expect([at.asked(), at.waits()]).toEqual([3, []]);
  });
});
