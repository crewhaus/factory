/**
 * The names CrewHaus lays on every program an agent's tool starts for a
 * project: its linter, a test suite, a git hook, a command the agent wrote.
 *
 * - `CREWHAUS_AGENT_TOOL` is the tool's name. `crewhaus` reads it to refuse
 *   what a person decides (`crewhaus approvals`, a run started for someone, a
 *   write to Home).
 * - `CREWHAUS_SERVER` is empty, so a `crewhaus` command the program runs acts
 *   on this computer, not on a remote Home named for a person's own shell.
 * - `CREWHAUS_LEASE_REF` is empty: the lease a job of Home's runs under is its own
 *   command's, never what a tool of it starts.
 *
 * It is a marker, not a boundary: a program can set or unset any of them for
 * what it starts itself.
 *
 * Every name is SET, and none is ever removed. Bun fills a name that is
 * missing from a program's environment from the `.env` files of the folder the
 * program starts in; a name that is there, an empty one included, it leaves
 * alone.
 */

/** The marker: the name of the agent's tool that started a program. */
const AGENT_TOOL = "CREWHAUS_AGENT_TOOL";
/** The remote Home a `crewhaus` command goes to. */
const SERVER = "CREWHAUS_SERVER";
/** The mutating lease a job of Home's runs under. */
const LEASE_REF = "CREWHAUS_LEASE_REF";

/**
 * A copy of `env`, a child's finished environment, marked as started by the
 * agent's tool `tool` and naming no remote Home and no lease. Call it last, on what is
 * handed to the spawn, so that nothing a caller forwards, sets or pins comes
 * after it. Every spelling of these names already in `env` gets the same
 * value (they are one name on Windows), and the plain spelling is always there.
 */
export function agentChildEnv<V extends string | undefined>(
  env: Readonly<Record<string, V>>,
  tool: string,
): Record<string, V | string> {
  const out: Record<string, V | string> = { ...env };
  for (const name of Object.keys(out)) {
    const upper = name.toUpperCase();
    if (upper === AGENT_TOOL) out[name] = tool;
    else if (upper === SERVER || upper === LEASE_REF) out[name] = "";
  }
  out[AGENT_TOOL] = tool;
  out[SERVER] = "";
  out[LEASE_REF] = "";
  return out;
}
