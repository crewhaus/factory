/**
 * The command lines that merge, push, release, publish or promote (#514, #517).
 *
 * A draft class's listed command prefixes run on their own, and none of them runs one of
 * these families: the spec refuses a prefix that covers a family, the agreement writes no
 * allow for it, and the growth proposals never offer one.
 *
 * DATA ONLY, like `./builtins.ts`.
 */

/** Each family as its program and the words that name the ship action. */
export const SHIP_COMMAND_FAMILIES: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(["git", "push"]),
  Object.freeze(["gh", "pr", "merge"]),
  Object.freeze(["gh", "release"]),
  Object.freeze(["gh", "api"]),
  Object.freeze(["npm", "publish"]),
  Object.freeze(["bun", "publish"]),
  Object.freeze(["pnpm", "publish"]),
  Object.freeze(["yarn", "publish"]),
  Object.freeze(["yarn", "npm", "publish"]),
  Object.freeze(["crewhaus", "deploy"]),
  Object.freeze(["crewhaus", "work", "merge"]),
  Object.freeze(["crewhaus", "work", "revert"]),
]);

const SHIP_PROGRAMS: ReadonlySet<string> = new Set(SHIP_COMMAND_FAMILIES.map((f) => f[0] ?? ""));

/** A program word as a command names it: its last path part, without a Windows suffix. */
function programOf(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word;
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/**
 * The ship family a command prefix covers, as the words a person reads (`"git push"`), or
 * `undefined` when it covers none. A prefix covers a family when one of the two word lists
 * starts with the other (`git`, `git push`, `git push origin`), or when it names a ship
 * program followed by an option, which can come before any verb (`git -C .`, `npm
 * --registry x`).
 */
export function shipCommandFamilyOf(prefix: string): string | undefined {
  const words = prefix
    .trim()
    .split(/\s+/)
    .filter((w) => w !== "");
  const first = words[0];
  if (first === undefined) return undefined;
  const program = programOf(first);
  if (!SHIP_PROGRAMS.has(program)) return undefined;
  const second = words[1];
  if (second?.startsWith("-") === true) return `${program} with an option before its command`;
  const own = [program, ...words.slice(1)];
  for (const family of SHIP_COMMAND_FAMILIES) {
    if (family[0] !== program) continue;
    const n = Math.min(family.length, own.length);
    let same = true;
    for (let i = 1; i < n; i++) {
      if (family[i] !== own[i]) {
        same = false;
        break;
      }
    }
    if (same) return family.join(" ");
  }
  return undefined;
}
