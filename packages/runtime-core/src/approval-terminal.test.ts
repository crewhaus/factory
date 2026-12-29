/**
 * The approval question on a real terminal, a pseudo-terminal of 80 columns: what the
 * person typed while the agent worked stands after the prompt, the call above it stays on
 * the screen to its last word, and so does the text that waited for an answer. The Ctrl-C
 * key is typed there too, as the byte a terminal sends: readline reads it, not the process.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const COLUMNS = 80;
const SESSIONS = mkdtempSync(join(tmpdir(), "crewhaus-approval-terminal-"));
afterAll(() => rmSync(SESSIONS, { recursive: true, force: true }));

/** The rows a terminal of {@link COLUMNS} columns shows for `bytes`, scrolled-off ones included. */
function screenOf(bytes: string): string[] {
  const rows: string[][] = [[]];
  let row = 0;
  let column = 0;
  const rowAt = (n: number): string[] => {
    while (rows.length <= n) rows.push([]);
    return rows[n] ?? [];
  };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal's own sequences
  const tokens = bytes.matchAll(/\u001b\[([?\d;]*)([A-Za-z])|([\s\S])/gu);
  for (const [, given = "", code, char] of tokens) {
    const n = Math.max(1, Number(given) || 1);
    if (code === "A") row = Math.max(0, row - n);
    else if (code === "B") row += n;
    else if (code === "C") column = Math.min(COLUMNS - 1, column + n);
    else if (code === "D") column = Math.max(0, column - n);
    else if (code === "G") column = n - 1;
    else if (code === "J" || code === "K") {
      rowAt(row).length = Math.min(rowAt(row).length, column);
      if (code === "J") rows.length = row + 1;
    } else if (code !== undefined) {
      if (!"mhl".includes(code)) throw new Error(`a sequence this screen does not know: ${code}`);
    } else if (char === "\r") column = 0;
    else if (char === "\n") rowAt(++row);
    else if (char !== undefined) {
      if (column === COLUMNS) {
        row++;
        column = 0;
      }
      const cells = rowAt(row);
      while (cells.length < column) cells.push(" ");
      cells[column++] = char;
    }
  }
  return rows.map((cells) => cells.join(""));
}

type Terminal = {
  /** Types `keys`. */
  type(keys: string): void;
  /** Waits until `pattern` stands in what was printed since the last wait. */
  seen(pattern: RegExp): Promise<void>;
  screen(): string[];
  readonly exited: Promise<number>;
};

/**
 * Runs the fixture in a shell on a terminal, types a first message, and gives the terminal
 * to `person`. When the run is over the shell prints its exit code and the terminal's modes.
 */
async function atTerminal<T>(
  given: { typed?: number; declared?: boolean; command: string; scene?: string },
  person: (terminal: Terminal) => Promise<T>,
): Promise<T> {
  let bytes = "";
  let from = 0;
  const decoder = new TextDecoder();
  let news = Promise.withResolvers<void>();
  const child = Bun.spawn(
    [
      "sh",
      "-c",
      '"$@"; echo "exit $?"; stty -a',
      "sh",
      process.execPath,
      join(import.meta.dir, "__test__", "approval-terminal-child.ts"),
      SESSIONS,
      String(given.typed ?? 0),
      given.declared === false ? "undeclared" : "declared",
      given.command,
      given.scene ?? "one",
    ],
    {
      cwd: SESSIONS,
      env: { ...process.env, TERM: "xterm-256color" },
      terminal: {
        cols: COLUMNS,
        rows: 24,
        data(_terminal, data) {
          bytes += decoder.decode(data, { stream: true });
          news.resolve();
        },
      },
    },
  );
  void child.exited.then(() => news.resolve());
  const seen = async (pattern: RegExp): Promise<void> => {
    for (;;) {
      const found = pattern.exec(bytes.slice(from));
      if (found !== null) {
        from += found.index + found[0].length;
        return;
      }
      if (child.exitCode !== null) throw new Error(`the run ended early:\n${bytes}`);
      await news.promise;
      news = Promise.withResolvers<void>();
    }
  };
  const type = (keys: string) => void child.terminal?.write(keys);
  try {
    await seen(/you> /);
    type("go\r");
    return await person({ type, seen, screen: () => screenOf(bytes), exited: child.exited });
  } finally {
    // The run is the shell's child: a terminal that is gone ends both.
    child.terminal?.close();
    child.kill("SIGKILL");
    await child.exited;
  }
}

/** The screen as it stands when the question has been asked, `keys` typed before it came. */
const askedWith = (keys: string, declared: boolean, command: string): Promise<string[]> =>
  atTerminal({ typed: keys.length, declared, command }, async (at) => {
    await at.seen(/\[thinking\]/);
    at.type(keys);
    // The prompt and, after it, all the text that was typed.
    await at.seen(new RegExp(`N\\] > t{${keys.replace(/[^t]/g, "").length}}`));
    return at.screen();
  });

/** The rows of `text` on the screen. */
const wrapped = (text: string): string[] => text.match(new RegExp(`.{1,${COLUMNS}}`, "g")) ?? [];

// Bun has no pseudo-terminal on Windows.
describe.skipIf(process.platform === "win32")("the question on a terminal", () => {
  const command = `echo ${"a".repeat(270)} && rm -rf THE_LAST_WORDS`;

  const lengthLine = (value: string) =>
    `The call is ${"command".length + JSON.stringify(value).length} characters long, in 1 field. Its start may be further up.`;

  test("a call stays whole above its prompt, however much was typed before it came", async () => {
    // The last one goes back to the start of what was typed.
    for (const keys of ["", "t".repeat(103), "t".repeat(310), `${"t".repeat(310)}\u0001`]) {
      const screen = await askedWith(keys, true, command);
      const prompt = screen.findLastIndex((row) => row.startsWith("approve Shell [y/N] > "));
      const call = [
        "Shell: asks to run with",
        ...wrapped(`  command: ${JSON.stringify(command)}`),
        lengthLine(command),
      ];
      expect(screen.slice(prompt - call.length, prompt)).toEqual(call);
      expect(screen.slice(prompt).join("")).toBe(
        `approve Shell [y/N] > ${keys.replace(/[^t]/g, "")}`,
      );
    }
    // Four runs, each a process of its own.
  }, 60_000);

  test("what says how much is missing stays too", async () => {
    const screen = await askedWith("t".repeat(310), false, `${"a".repeat(9_000)} the end`);
    const prompt = screen.findLastIndex((row) => row.startsWith("Run Shell? You have not seen"));
    const above = screen.slice(0, prompt).join("");
    expect(above).toMatch(
      /This is not all of it: \d+ characters are not shown\.The call is 9017 characters long, in 1 field\. Its start may be further up\.All of it is in .+, in the call tu_1: open it in an editor\.$/,
    );
  }, 60_000);

  test.each([
    ["short", "second", ['approve Shell {"command":"second"} [y/N] > ']],
    [
      "long",
      command,
      [
        "Shell: asks to run with",
        ...wrapped(`  command: ${JSON.stringify(command)}`),
        lengthLine(command),
        "approve Shell [y/N] > ",
      ],
    ],
  ])(
    "text that waited stands whole above the second question, a %s one",
    async (_, second, question) => {
      const screen = await atTerminal({ command: second, scene: "text-waits" }, async (at) => {
        await at.seen(/first"\} \[y\/N\] > /);
        at.type("n\r");
        await at.seen(/The last line[\s\S]*N\] > /);
        return at.screen();
      });
      expect(screen.slice(-question.length - 1)).toEqual([
        "The last line of the text.",
        ...question,
      ]);
    },
    60_000,
  );

  test("a call starts on a row of its own, also when the person has typed since the last one", async () => {
    const screen = await atTerminal({ command, scene: "two" }, async (at) => {
      await at.seen(/first"\} \[y\/N\] > /);
      // The first answer, and what the person already types for later.
      at.type("n\rabc");
      await at.seen(/Shell \[y\/N\] > abc/);
      return at.screen();
    });
    const header = screen.indexOf("Shell: asks to run with");
    expect(screen.slice(header)).toEqual([
      "Shell: asks to run with",
      ...wrapped(`  command: ${JSON.stringify(command)}`),
      lengthLine(command),
      "approve Shell [y/N] > abc",
    ]);
  }, 60_000);

  describe("the Ctrl-C key", () => {
    const CTRL_C = "\u0003";
    const STOPPED = "[turn aborted; press Ctrl-C again to exit]";
    /** What the shell says once the run is over: its exit code, and the modes it left. */
    const over = async (at: Terminal, code: number) => {
      await at.seen(new RegExp(`exit ${code}\\r?\\n`));
      await at.exited;
      const modes = at.screen().join(" ").split(/\s+/);
      expect(modes).toContain("icanon");
      expect(modes).toContain("echo");
    };

    test("stops a turn that works; the next line is the next message, and at the idle prompt the key ends the run", async () => {
      await atTerminal({ command: "", scene: "thinks" }, async (at) => {
        await at.seen(/\[thinking\]/);
        at.type(CTRL_C);
        await at.seen(/you> /);
        expect(at.screen()).toContain(STOPPED);
        at.type("y\r");
        await at.seen(/answers y\r?\n[\s\S]*you> /);
        at.type(CTRL_C);
        await over(at, 0);
        expect(at.screen().filter((row) => row === STOPPED)).toHaveLength(1);
      });
    }, 60_000);

    test("answers the open question with no: what waited follows, and the next line is the next message", async () => {
      await atTerminal({ command: "second", scene: "text-waits" }, async (at) => {
        await at.seen(/first"\} \[y\/N\] > /);
        // Half an answer goes with its question.
        at.type(`ye${CTRL_C}`);
        await at.seen(/you> /);
        at.type("y\r");
        await at.seen(/answers y\r?\n[\s\S]*you> /);
        const screen = at.screen();
        const stopped = screen.indexOf(STOPPED);
        const text = screen.indexOf("The last line of the text.");
        expect(stopped).toBeGreaterThan(-1);
        expect(text).toBeGreaterThan(stopped);
        expect(screen.indexOf("you> y")).toBeGreaterThan(text);
        expect(screen.join("\n")).not.toContain("[Shell ran]");
        expect(screen.join("\n")).not.toContain('"second"');
      });
    }, 60_000);

    test("no later call of that turn runs, not even one that a rule allows", async () => {
      await atTerminal({ command: "first", scene: "allowed-next" }, async (at) => {
        await at.seen(/N\] > /);
        at.type(CTRL_C);
        await at.seen(/you> /);
        expect(at.screen().join("\n")).not.toContain("Note");
      });
      // Without the key it does.
      await atTerminal({ command: "first", scene: "allowed-next" }, async (at) => {
        await at.seen(/N\] > /);
        at.type("n\r");
        await at.seen(/\[Note ran\]/);
      });
    }, 60_000);

    test("tells a tool at work to stop, and the next message is asked for once it has", async () => {
      await atTerminal({ command: "heed" }, async (at) => {
        await at.seen(/N\] > /);
        at.type("y\r");
        await at.seen(/\[works\]/);
        at.type(CTRL_C);
        await at.seen(/\[told to stop\][\s\S]*you> /);
        expect(at.screen()).toContain(STOPPED);
        at.type("y\r");
        await at.seen(/answers y/);
      });
    }, 60_000);

    test("pressed twice while a tool does not stop, it ends the run and leaves the terminal as it was", async () => {
      await atTerminal({ command: "hang" }, async (at) => {
        await at.seen(/N\] > /);
        at.type("y\r");
        await at.seen(/\[Shell ran\]/);
        at.type(CTRL_C);
        await at.seen(/again to exit\]/);
        at.type(CTRL_C);
        await at.seen(/\[exiting\]/);
        await over(at, 130);
      });
    }, 60_000);
  });
});
