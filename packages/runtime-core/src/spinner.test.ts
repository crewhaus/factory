import { describe, expect, spyOn, test } from "bun:test";
import {
  type CliOutputOptions,
  createCliOutput,
  isSpinnerEnabled,
  writeToTerminal,
} from "./spinner";

const HIDE = "\x1b[?25l";
const SHOW = "\x1b[?25h";
const CLEAR = "\r\x1b[K";

/**
 * Deterministic harness: captures every raw write, drives the animation tick
 * by hand, and exposes a mutable clock — so the spinner is testable without a
 * real TTY or wall-clock timers.
 */
function harness(overrides: Partial<CliOutputOptions> = {}) {
  const writes: string[] = [];
  let tickFn: (() => void) | undefined;
  let clearedCount = 0;
  let unrefCount = 0;
  let clock = 0;
  const out = createCliOutput({
    enabled: true,
    color: false,
    frames: ["A", "B", "C"],
    intervalMs: 80,
    now: () => clock,
    write: (s) => {
      writes.push(s);
    },
    setIntervalImpl: (fn) => {
      tickFn = fn;
      return {
        unref: () => {
          unrefCount += 1;
        },
      };
    },
    clearIntervalImpl: () => {
      clearedCount += 1;
      tickFn = undefined;
    },
    ...overrides,
  });
  return {
    out,
    writes,
    tick: () => tickFn?.(),
    setClock: (n: number) => {
      clock = n;
    },
    get clearedCount() {
      return clearedCount;
    },
    get unrefCount() {
      return unrefCount;
    },
    get hasTimer() {
      return tickFn !== undefined;
    },
  };
}

describe("createCliOutput — disabled", () => {
  test("start/setLabel/stop are no-ops and write passes through verbatim", () => {
    const h = harness({ enabled: false });
    h.out.spinner.start("thinking", { prefix: "agent> " });
    h.out.spinner.setLabel("working");
    h.out.spinner.hold();
    h.out.spinner.release();
    h.out.write("hello");
    h.out.spinner.stop();
    expect(h.out.spinner.active).toBe(false);
    // No cursor codes, no clears — exactly the bytes that were written.
    expect(h.writes).toEqual(["hello"]);
    expect(h.hasTimer).toBe(false);
  });
});

describe("createCliOutput — enabled animation", () => {
  test("start hides the cursor, renders the first frame with prefix+label, and unrefs the timer", () => {
    const h = harness();
    h.out.spinner.start("thinking", { prefix: "agent> " });
    expect(h.out.spinner.active).toBe(true);
    expect(h.writes[0]).toBe(HIDE);
    expect(h.writes[1]).toBe(`${CLEAR}agent> A thinking…`);
    expect(h.unrefCount).toBe(1);
    expect(h.hasTimer).toBe(true);
  });

  test("each tick advances the frame and redraws in place", () => {
    const h = harness();
    h.out.spinner.start("thinking", { prefix: "agent> " });
    h.tick();
    h.tick();
    expect(h.writes.at(-2)).toBe(`${CLEAR}agent> B thinking…`);
    expect(h.writes.at(-1)).toBe(`${CLEAR}agent> C thinking…`);
  });

  test("setLabel updates the text without restarting the timer", () => {
    const h = harness();
    h.out.spinner.start("thinking", { prefix: "agent> " });
    const before = h.clearedCount;
    h.out.spinner.setLabel("running bash");
    expect(h.writes.at(-1)).toBe(`${CLEAR}agent> A running bash…`);
    expect(h.clearedCount).toBe(before); // no new interval churn
  });

  test("relabel via start() keeps the same timer and prefix", () => {
    const h = harness();
    h.out.spinner.start("thinking", { prefix: "agent> " });
    h.out.spinner.start("running 2 tools"); // no prefix override
    expect(h.writes.at(-1)).toBe(`${CLEAR}agent> A running 2 tools…`);
    expect(h.clearedCount).toBe(0);
  });

  test("stop clears the interval, erases the glyph, keeps the prefix, restores the cursor; idempotent", () => {
    const h = harness();
    h.out.spinner.start("thinking", { prefix: "agent> " });
    h.out.spinner.stop();
    expect(h.out.spinner.active).toBe(false);
    expect(h.clearedCount).toBe(1);
    expect(h.writes.at(-1)).toBe(`${CLEAR}agent> ${SHOW}`);
    const n = h.writes.length;
    h.out.spinner.stop(); // second stop is a no-op
    expect(h.writes.length).toBe(n);
    expect(h.clearedCount).toBe(1);
  });

  test("setLabel before start is a no-op", () => {
    const h = harness();
    h.out.spinner.setLabel("nope");
    expect(h.writes).toEqual([]);
    expect(h.out.spinner.active).toBe(false);
  });

  test("elapsed seconds surface only once past 1s", () => {
    const h = harness();
    h.setClock(0);
    h.out.spinner.start("thinking");
    h.setClock(900);
    h.tick();
    expect(h.writes.at(-1)).toBe(`${CLEAR}B thinking…`); // <1s: no readout
    h.setClock(2400);
    h.tick();
    expect(h.writes.at(-1)).toBe(`${CLEAR}C thinking… (2s)`);
  });
});

describe("createCliOutput — write() interplay with a live spinner", () => {
  test("write erases the live line first, then emits the payload", () => {
    const h = harness();
    h.out.spinner.start("running echo", { prefix: "" });
    const base = h.writes.length;
    h.out.write("[tool: echo]\n");
    expect(h.writes.slice(base)).toEqual([CLEAR, "[tool: echo]\n"]);
  });

  test("write is a plain pass-through once the spinner has stopped", () => {
    const h = harness();
    h.out.spinner.start("thinking");
    h.out.spinner.stop();
    const base = h.writes.length;
    h.out.write("answer text");
    expect(h.writes.slice(base)).toEqual(["answer text"]);
  });
});

describe("createCliOutput — hold() and release()", () => {
  test("hold erases a live animation and its prefix; release draws both again", () => {
    const h = harness();
    h.out.spinner.start("thinking", { prefix: "agent> " });
    h.out.spinner.hold();
    expect(h.writes.at(-1)).toBe(`${CLEAR}${SHOW}`);
    expect(h.hasTimer).toBe(false);
    expect(h.out.spinner.active).toBe(false);
    const n = h.writes.length;
    h.out.spinner.hold(); // a second hold is a no-op
    expect(h.writes.length).toBe(n);
    h.out.spinner.release();
    expect(h.writes.slice(n)).toEqual([HIDE, `${CLEAR}agent> A thinking…`]);
    expect(h.hasTimer).toBe(true);
    expect(h.out.spinner.active).toBe(true);
    h.out.spinner.release(); // and so is a second release
    expect(h.writes.length).toBe(n + 2);
  });

  test("while held nothing writes, and release prints what waited and draws the last label", () => {
    const h = harness();
    h.out.spinner.hold();
    h.out.spinner.start("running alpha", { prefix: "agent> " });
    h.tick();
    h.out.spinner.setLabel("running 2 tools");
    h.out.spinner.start("running beta");
    h.tick();
    expect(h.writes).toEqual([]);
    expect(h.hasTimer).toBe(false);
    h.out.write("[tool: beta]");
    h.out.write("\n");
    expect(h.writes).toEqual([]);
    h.out.spinner.release();
    expect(h.writes[0]).toBe("[tool: beta]\n");
    expect(h.writes.slice(1)).toEqual([HIDE, `${CLEAR}agent> A running beta…`]);
    h.out.spinner.stop();
    expect(h.writes.at(-1)).toBe(`${CLEAR}agent> ${SHOW}`);
  });

  test("what waited is printed once, also with the animation disabled", () => {
    const h = harness({ enabled: false });
    h.out.spinner.hold();
    h.out.write("one ");
    h.out.write("two");
    h.out.spinner.release();
    h.out.write(" three");
    h.out.spinner.release();
    h.out.spinner.hold();
    h.out.spinner.release();
    expect(h.writes).toEqual(["one two", " three"]);
  });

  test("notice prints at once, held or not", () => {
    const h = harness();
    h.out.spinner.start("thinking");
    h.out.notice("[first]\n");
    expect(h.writes.slice(-2)).toEqual([CLEAR, "[first]\n"]);
    h.out.spinner.hold();
    const n = h.writes.length;
    h.out.write("text\n");
    h.out.notice("[second]\n");
    expect(h.writes.slice(n)).toEqual(["[second]\n"]);
    h.out.spinner.release();
    expect(h.writes[n + 1]).toBe("text\n");
  });

  test("an unfinished line of what waited is not drawn over", () => {
    // Drawn by release itself.
    const h = harness();
    h.out.spinner.start("running alpha");
    h.out.spinner.hold();
    const n = h.writes.length;
    h.out.write("first\nhalf a li");
    h.out.spinner.release();
    expect(h.writes.slice(n)).toEqual(["first\nhalf a li", "\n", HIDE, `${CLEAR}A running alpha…`]);
    // Drawn later, once more has been added to it.
    const later = harness();
    later.out.spinner.hold();
    later.out.write("half a li");
    later.out.spinner.release();
    later.out.write("ne");
    later.out.spinner.start("running beta");
    expect(later.writes.slice(0, 3)).toEqual(["half a li", "ne", "\n"]);
    // A line that was finished, and the animation's own prefix, need no other.
    for (const [text, prefix] of [
      ["a line\n", ""],
      ["agent> ", "agent> "],
    ] as const) {
      const none = harness();
      none.out.spinner.hold();
      none.out.write(text);
      none.out.spinner.release();
      none.out.spinner.start("thinking", { prefix });
      expect(none.writes).toEqual([text, HIDE, `${CLEAR}${prefix}A thinking…`]);
    }
  });

  test("hold ends a line that was left unfinished, and only such a line", () => {
    const h = harness();
    const held = (): string[] => {
      const n = h.writes.length;
      h.out.spinner.hold();
      return h.writes.slice(n);
    };
    expect(held()).toEqual([]);
    h.out.write("first\nhalf a li");
    h.out.spinner.release();
    // What waited ended without a line break.
    expect(held()).toEqual(["\n"]);
    h.out.write("half a li");
    h.out.spinner.release();
    h.out.write("ne\n"); // finished after the release
    expect(held()).toEqual([]);
    h.out.spinner.release();
    // Written while nothing was held, in two parts.
    h.out.write("a line\nhalf ");
    h.out.write("a line");
    expect(held()).toEqual(["\n"]);
    h.out.spinner.release();
    // An animation is erased and leaves nothing on its line.
    h.out.spinner.start("thinking", { prefix: "agent> " });
    expect(held()).toEqual([`${CLEAR}${SHOW}`]);
    h.out.spinner.release();
    h.out.spinner.stop(); // leaves its prefix
    expect(held()).toEqual(["\n"]);
    h.out.spinner.release();
  });

  test("the terminal's line is ended whoever wrote on it; an output that goes elsewhere stays as it is", () => {
    const printed: string[] = [];
    const spy = spyOn(process.stdout, "write").mockImplementation(((s: unknown) => {
      printed.push(String(s));
      return true;
    }) as typeof process.stdout.write);
    const inside = createCliOutput({ enabled: false });
    const elsewhere = harness({ enabled: false });
    try {
      inside.write("half a li");
      elsewhere.out.write("half a li");
      elsewhere.out.spinner.hold();
      expect(printed).toEqual(["half a li", "\n"]);
      // Ended once.
      inside.spinner.hold();
      expect(printed).toHaveLength(2);
      expect(elsewhere.writes).toEqual(["half a li"]);
    } finally {
      elsewhere.out.spinner.release();
      inside.spinner.release();
      spy.mockRestore();
    }
  });

  test("every output on the process's stdout waits, until nobody holds", () => {
    const printed: string[] = [];
    const spy = spyOn(process.stdout, "write").mockImplementation(((s: unknown) => {
      printed.push(String(s));
      return true;
    }) as typeof process.stdout.write);
    const [asks, inside] = [0, 1].map(() => createCliOutput({ enabled: false }));
    // Asks at the terminal too, though what it prints goes elsewhere.
    const elsewhere = harness({ enabled: false });
    try {
      asks?.spinner.hold();
      elsewhere.out.spinner.hold();
      inside?.write("one ");
      asks?.write("two ");
      writeToTerminal("three\n");
      elsewhere.out.write("four");
      asks?.spinner.release();
      inside?.spinner.release(); // it held nothing
      expect(printed).toEqual([]);
      expect(elsewhere.writes).toEqual([]);
      elsewhere.out.spinner.release();
      expect(printed).toEqual(["one two three\n"]);
      expect(elsewhere.writes).toEqual(["four"]);
      writeToTerminal("five");
      expect(printed.at(-1)).toBe("five");
    } finally {
      asks?.spinner.release();
      elsewhere.out.spinner.release();
      spy.mockRestore();
    }
  });

  test("an animation of another output on the terminal rests too", () => {
    const printed: string[] = [];
    const spy = spyOn(process.stdout, "write").mockImplementation(((s: unknown) => {
      printed.push(String(s));
      return true;
    }) as typeof process.stdout.write);
    const asks = createCliOutput({ enabled: false });
    const h = harness({ write: undefined });
    try {
      h.out.spinner.start("running alpha");
      asks.spinner.hold();
      const n = printed.length;
      h.tick();
      h.out.spinner.setLabel("running beta");
      expect(h.out.spinner.active).toBe(false);
      h.out.spinner.stop();
      expect(h.hasTimer).toBe(false);
      // Only the cursor it hid comes back.
      expect(printed.slice(n)).toEqual([SHOW]);
    } finally {
      asks.spinner.release();
      spy.mockRestore();
    }
  });

  test("stopped while held, there is nothing left to draw", () => {
    const h = harness();
    h.out.spinner.start("thinking", { prefix: "agent> " });
    h.out.spinner.hold();
    const n = h.writes.length;
    h.out.spinner.stop();
    h.out.spinner.release();
    expect(h.writes.length).toBe(n);
    expect(h.hasTimer).toBe(false);
    // The next animation starts without the forgotten prefix.
    h.out.spinner.start("retrying");
    expect(h.writes.at(-1)).toBe(`${CLEAR}A retrying…`);
  });
});

describe("createCliOutput — color", () => {
  test("color:true wraps glyph and label in ANSI, monochrome otherwise", () => {
    const h = harness({ color: true });
    h.out.spinner.start("thinking", { prefix: "agent> " });
    const line = h.writes[1] ?? "";
    expect(line).toContain("\x1b[36m"); // cyan glyph
    expect(line).toContain("\x1b[2m"); // dim label
    expect(line).toContain("thinking…");
  });
});

describe("isSpinnerEnabled", () => {
  test("requires a TTY by default", () => {
    expect(isSpinnerEnabled({}, false)).toBe(false);
    expect(isSpinnerEnabled({}, true)).toBe(true);
  });

  test("a dumb terminal disables it", () => {
    expect(isSpinnerEnabled({ TERM: "dumb" }, true)).toBe(false);
    expect(isSpinnerEnabled({ TERM: "xterm-256color" }, true)).toBe(true);
  });

  test("CREWHAUS_SPINNER falsy values force off even on a TTY", () => {
    for (const v of ["0", "false", "off", "no", "OFF", " No "]) {
      expect(isSpinnerEnabled({ CREWHAUS_SPINNER: v }, true)).toBe(false);
    }
  });

  test("CREWHAUS_SPINNER truthy values force on, but stay TTY-gated", () => {
    expect(isSpinnerEnabled({ CREWHAUS_SPINNER: "1" }, true)).toBe(true);
    expect(isSpinnerEnabled({ CREWHAUS_SPINNER: "1" }, false)).toBe(false);
    // An explicit truthy value overrides even TERM=dumb.
    expect(isSpinnerEnabled({ CREWHAUS_SPINNER: "1", TERM: "dumb" }, true)).toBe(true);
  });
});
