import { expect, test } from "bun:test";
import { turn, withinSignal } from "./deadline";

const late = () => "late" as const;

test("a step's answer, its failure, and no wait at all without a signal", async () => {
  const { signal } = new AbortController();
  expect(await withinSignal(signal, async () => 1, late)).toBe(1);
  expect(await withinSignal(undefined, async () => 2, late)).toBe(2);
  await expect(
    withinSignal(
      signal,
      async () => {
        throw new Error("its own");
      },
      late,
    ),
  ).rejects.toThrow("its own");
});

test("a signal that aborted already starts no step", async () => {
  let ran = false;
  expect(
    await withinSignal(
      AbortSignal.abort(),
      async () => {
        ran = true;
      },
      late,
    ),
  ).toBe("late");
  expect(ran).toBe(false);
});

test("a step left behind answers late, however it ends, and its failure is never unhandled", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  try {
    const ended = new AbortController();
    let fail: (err: Error) => void = () => undefined;
    const answer = withinSignal(
      ended.signal,
      () =>
        new Promise<never>((_, reject) => {
          fail = reject;
        }),
      late,
    );
    ended.abort();
    expect(await answer).toBe("late");
    fail(new Error("too late to matter"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // A step that fails because the signal aborted is late too, not a failure of its own.
    const aborting = new AbortController();
    expect(
      await withinSignal(
        aborting.signal,
        async () => {
          aborting.abort();
          throw new Error("aborted");
        },
        late,
      ),
    ).toBe("late");
  } finally {
    process.off("unhandledRejection", note);
  }
  expect(unhandled).toEqual([]);
});

test("a plain timeout ends the steps after it is due, however many it was listened to for", async () => {
  // Bun 1.3.14 forgets a timeout whose listeners were added and removed many times.
  const signal = AbortSignal.timeout(100);
  const giveUp = performance.now() + 4_000;
  let last: "step" | "late" = "step";
  while (last === "step" && performance.now() < giveUp) {
    last = await withinSignal(
      signal,
      async () => {
        await turn();
        return "step" as const;
      },
      () => "late" as const,
    );
  }
  expect(last).toBe("late");
});
