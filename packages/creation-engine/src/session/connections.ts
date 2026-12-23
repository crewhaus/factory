/**
 * How a session reads a repository Home is connected to: the connection as a source of the
 * tray, and the variable its credential is read from when the repository is fetched. Home and
 * the terminal read the same records through here.
 */
import { foldConnections, readSubjects } from "@crewhaus/control-records";
import type { RepositoryCredential, SourceAdd } from "./sources";
import { SessionError } from "./store";

const connectionsOf = (hangarRoot: string) => {
  const fold = foldConnections(hangarRoot, { cap: Number.MAX_SAFE_INTEGER });
  return fold.ok ? fold.connections : [];
};

/** The name a repository is read under when nobody gives one: its own, made a plain word. */
function sourceName(target: string): string {
  const name = (target.split(/[\\/]/).pop() ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "")
    .slice(0, 40);
  return name === "" ? "project" : name;
}

/** A connection Home holds, as a source a session can read; refused when there is none. */
export function connectionSource(
  hangarRoot: string,
  connection: string,
  name?: string,
): Extract<SourceAdd, { readonly kind: "repo" }> {
  const found = connectionsOf(hangarRoot).find((c) => c.id === connection);
  const subjects = readSubjects(hangarRoot);
  const subject = subjects.state === "present" ? subjects.subjects[connection] : undefined;
  const target = subject?.repo ?? subject?.path;
  if (found === undefined || target === undefined) {
    throw new SessionError("not_found", "No connection has that id.");
  }
  return {
    kind: "repo",
    connection,
    binding: name ?? sourceName(target),
    provider: found.provider,
    target,
  };
}

/** The connection to a hosted repository, `owner/name`, when Home has one. */
export function connectionTo(hangarRoot: string, repo: string): string | undefined {
  const subjects = readSubjects(hangarRoot);
  if (subjects.state !== "present") return undefined;
  return connectionsOf(hangarRoot).find((c) => subjects.subjects[c.id]?.repo === repo)?.id;
}

/**
 * Where a connected repository's credential is read, and the server it is for. A connection
 * whose credential is not a variable this session can read, or whose server Home cannot
 * read, is refused, with what would fix it.
 */
export function credentialFrom(hangarRoot: string): (connection: string) => RepositoryCredential {
  return (connection) => {
    const found = connectionsOf(hangarRoot).find((c) => c.id === connection);
    if (found === undefined) return { ok: false, remedy: "connect-github" };
    const read = readSubjects(hangarRoot);
    const subject = read.state === "present" ? read.subjects[connection] : undefined;
    if (subject === undefined) return { ok: false, remedy: "connect-github" };
    const server = subject.apiOrigin !== undefined ? { apiOrigin: subject.apiOrigin } : {};
    const ref = found.credentialRef;
    if (ref === undefined) return { ok: true, ...server };
    return ref.kind === "env"
      ? { ok: true, credentialRef: ref, ...server }
      : { ok: false, remedy: "connect-github" };
  };
}
