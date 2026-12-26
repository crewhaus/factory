/** The `yaml` package, for a test of a package that has no YAML parser of its own. */
import { Parser, parse } from "yaml";

/** What a YAML text reads as. */
export { parse as readYaml };

/** Count the parses of YAML from here on, until `stop` answers how many there were. */
function countParses(): { stop(): number } {
  const real = Parser.prototype.parse;
  let count = 0;
  Parser.prototype.parse = function (this: Parser, ...args: Parameters<typeof real>) {
    count += 1;
    return real.apply(this, args);
  };
  return {
    stop: () => {
      Parser.prototype.parse = real;
      return count;
    },
  };
}

/** How often a text is parsed as YAML while `body` runs. */
export function parsesIn(body: () => unknown): number {
  const counted = countParses();
  let count = 0;
  try {
    body();
  } finally {
    count = counted.stop();
  }
  return count;
}

/** The same for a body that is waited for. */
export async function parsesDuring(body: () => Promise<unknown>): Promise<number> {
  const counted = countParses();
  let count = 0;
  try {
    await body();
  } finally {
    count = counted.stop();
  }
  return count;
}
