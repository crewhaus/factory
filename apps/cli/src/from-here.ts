/**
 * The commands a verb prints for a person to run next, made to act on the same harness from
 * the folder they are in: a verb that takes `--harness` gets what they gave, and any other
 * command is run in the harness's own folder.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { shellQuote } from "./schedule-generate";

/** The verbs among printed commands that take `--harness`. */
export const TAKES_HARNESS: readonly (readonly [verb: string, sub: string])[] = [
  ["rehearse", "run"],
  ["rehearse", "list"],
  ["rehearse", "show"],
  ["deploy", "activate"],
  ["deploy", "gates"],
  ["deploy", "rollback"],
  ["deploy", "list"],
  ["repo", "bind"],
  ["repo", "sync"],
  ["github", "refresh"],
];

const realOf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

export type FromHere = (command: string) => string;

/**
 * What to print for a command about the harness at `dir`, which `given` (`--harness`) named.
 *
 * First consumers: `crewhaus deploy activate`, `gates` and `rollback`, and `crewhaus rehearse`.
 */
export function fromHere(
  dir: string,
  given: string | true | undefined,
  cwd: string = process.cwd(),
): FromHere {
  if (typeof given !== "string" || realOf(dir) === realOf(resolve(cwd))) {
    return (command) => command;
  }
  return (command) => {
    const [program, verb, sub, ...rest] = command.split(" ");
    const takes = TAKES_HARNESS.some(([v, s]) => v === verb && s === sub);
    if (program !== "crewhaus" || !takes) return `cd ${shellQuote(dir)} && ${command}`;
    return rest.includes("--harness") ? command : `${command} --harness ${shellQuote(given)}`;
  };
}
