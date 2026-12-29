/**
 * Input a person types at a terminal with nothing shown: hiding it, and reading its lines.
 * The hiding is undone and the reader closed by whoever started them; an open reader keeps
 * the command from ending.
 */
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

/** Standard input's lines, one for each `read`; `undefined` at its end. */
export function stdinReader(): { read: () => Promise<string | undefined>; close: () => void } {
  let lines: AsyncIterator<string> | undefined;
  let close = (): void => undefined;
  return {
    read: async () => {
      if (lines === undefined) {
        const rl = createInterface({ input: process.stdin, terminal: false });
        close = () => rl.close();
        lines = rl[Symbol.asyncIterator]();
      }
      const next = await lines.next();
      return next.done === true ? undefined : next.value;
    },
    close: () => close(),
  };
}

/**
 * `stty -echo` on the controlling terminal, undone by the returned function or on Ctrl-C. It
 * runs beside what is typed, so it is given `PATH` and no other variable of this process.
 */
export function hideTypedInput(): (() => void) | undefined {
  if (process.platform === "win32") return undefined;
  const stty = (setting: string): boolean => {
    try {
      return (
        spawnSync("stty", [setting], {
          stdio: ["inherit", "ignore", "ignore"],
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        }).status === 0
      );
    } catch {
      return false;
    }
  };
  if (!stty("-echo")) return undefined;
  const onInterrupt = (): void => {
    stty("echo");
    process.exit(130);
  };
  process.once("SIGINT", onInterrupt);
  return () => {
    process.removeListener("SIGINT", onInterrupt);
    stty("echo");
  };
}
