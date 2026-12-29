/**
 * A command run in-process the way the dispatch runs it: `startRefusal` is asked first, and
 * the command runs only when it has nothing to say. For a test of what a verb does under the
 * markers a job of Home's or an agent's tool gives it.
 */
import { startRefusal } from "../verb-starters";

export async function atDispatch<T>(
  /** The whole command line after `crewhaus`, its verb first. */
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  run: () => T | Promise<T>,
): Promise<T | { readonly lines: readonly string[]; readonly exitCode: number }> {
  const refused = await startRefusal(argv, env);
  if (refused !== undefined) return { lines: refused.line.split("\n"), exitCode: refused.exitCode };
  return run();
}
