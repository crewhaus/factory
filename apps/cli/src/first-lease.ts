/**
 * GitHub access for a harness that is about to start (#522), so its first turn has it: the
 * leases Home's sweep would mint within five minutes, minted before the process is there.
 * Upkeep like that sweep's, so it writes no receipt. It never stops a start: whatever goes
 * wrong is a line with the command that tries again.
 */
import { readConnectionBindings, readHomeInstallationBindings } from "@crewhaus/control-records";
import type { GithubAccessPorts } from "@crewhaus/control-service";
import { refreshLeases } from "@crewhaus/github-app";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { leaseProblem, readLease, shellWord } from "@crewhaus/tool-codehost/credentials";
import { type HomeAsked, githubAccess } from "./github-access";

/** How long a start waits for all of it: Home's secret store and every request. */
const DEADLINE_MS = 10_000;

const TOO_SLOW = "it took longer than ten seconds.";

export type FirstLeaseOptions = {
  readonly hangarRoot: string;
  /** The harness as Home lists it: its row's id, at that row's folder. */
  readonly harness: { readonly id: string; readonly dir: string };
  /** The command that starts it, and the folder that was run in. */
  readonly asked: HomeAsked;
  readonly keychain?: KeychainPort | undefined;
  /** How GitHub is reached; injected in tests, which point it at a fake. */
  readonly ports?: GithubAccessPorts["ports"] | undefined;
  /** When to give up; injected in tests. */
  readonly deadline?: (() => AbortSignal) | undefined;
};

/** Reject when `signal` fires, however long `work` would still take. */
async function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop = () => {};
  const over = new Promise<never>((_, reject) => {
    stop = () => reject(new Error(TOO_SLOW));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, over]);
  } finally {
    signal.removeEventListener("abort", stop);
    // Whichever lost has no reader any more.
    void work.catch(() => {});
    void over.catch(() => {});
  }
}

/** The names a harness's own file binds through a GitHub App, for a line about them. */
function namesIn(dir: string): readonly string[] {
  const read = readConnectionBindings(dir);
  return read.state === "present"
    ? Object.entries(read.file.bindings).flatMap(([name, b]) =>
        b.credentialRef?.kind === "installation" ? [name] : [],
      )
    : [];
}

const retryLine = (dir: string): string =>
  `  try: crewhaus github refresh --harness ${shellWord(dir)}`;

/**
 * What a start says when a `.env` file in the folder it was run in names Home's folders
 * (`refusal`): nothing is minted from there, and a harness that has a repository through a
 * GitHub App is told so. Reads the harness's own file alone.
 */
export function notFromHere(dir: string, refusal: string): readonly string[] {
  return namesIn(dir).length === 0
    ? []
    : [`  GitHub access was not issued: ${refusal}`, retryLine(dir)];
}

/**
 * Mint what is missing. Answers the lines to print: none when the harness has no repository
 * through a GitHub App, or has its access. Home's secret store is opened, and GitHub asked,
 * only when Home's own record holds a binding for the harness; access with time left is kept.
 */
export async function mintFirstLeases(opts: FirstLeaseOptions): Promise<readonly string[]> {
  const { hangarRoot, harness } = opts;
  const retry = retryLine(harness.dir);
  const not = (failed: readonly { readonly binding: string; readonly why: string }[]) =>
    failed.length === 0
      ? []
      : [...failed.map((f) => `  GitHub access for ${f.binding} was not issued: ${f.why}`), retry];
  let names: readonly string[] = [];
  try {
    const recorded = readHomeInstallationBindings(hangarRoot);
    if (recorded.state === "unreadable") {
      names = namesIn(harness.dir);
      return not(names.map((binding) => ({ binding, why: recorded.reason })));
    }
    names = Object.keys(
      recorded.state === "present" ? (recorded.bindings[harness.id] ?? {}) : {},
    ).sort();
    if (names.length === 0) return [];
    const over = (opts.deadline ?? (() => AbortSignal.timeout(DEADLINE_MS)))();
    const ports = opts.ports ?? {};
    const ask = ports.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
    const answer = await within(
      refreshLeases({
        hangarRoot,
        harnesses: [harness],
        ...githubAccess(hangarRoot, opts.asked, opts.keychain, {
          ...ports,
          // One deadline for every request together, beside each request's own.
          fetch: (input, init) =>
            within(
              ask(input, {
                ...init,
                signal: AbortSignal.any([over, ...(init.signal ? [init.signal] : [])]),
              }),
              over,
            ),
        }),
      }),
      over,
    );
    return not(answer.failed);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    const now = (opts.ports?.now ?? Date.now)();
    // What was issued before it stopped stands.
    return not(
      names
        .filter((name) => leaseProblem(readLease(harness.dir, name), now) !== undefined)
        .map((binding) => ({ binding, why })),
    );
  }
}
