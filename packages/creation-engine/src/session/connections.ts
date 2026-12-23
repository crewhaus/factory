/**
 * How a session reads a repository Home is connected to: the connection as a source of the
 * tray, and the variable its credential is read from when the repository is fetched. Home and
 * the terminal read the same records through here.
 */
import { foldConnections, readSubjects } from "@crewhaus/control-records";
import { otherServerOf } from "@crewhaus/tool-codehost/credentials";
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

type Connected = ReturnType<typeof connectionsOf>[number];
type Subjects = Extract<ReturnType<typeof readSubjects>, { readonly state: "present" }>["subjects"];

const subjectsOf = (hangarRoot: string): Subjects => {
  const read = readSubjects(hangarRoot);
  return read.state === "present" ? read.subjects : {};
};

/**
 * Why a setup cannot use this connection, in the words every head answers; `undefined` when
 * it can. A plan names its repository by `owner/name` alone, which is one on GitHub's own
 * server, and a setup has no GitHub App token to read with.
 */
function unusable(found: Connected, subject: Subjects[string]): string | undefined {
  const server = otherServerOf(subject);
  if (server !== undefined) {
    return `${subject.repo ?? subject.label} is on ${server}. For now, a setup makes harnesses for GitHub's own server only. The repository stays connected for the harnesses that use it.`;
  }
  return found.credentialRef?.kind === "installation"
    ? "A setup cannot read a repository connected through the GitHub App yet. You can still name it as the repository to work on."
    : undefined;
}

/**
 * A connection Home holds, as a source a session can read. Refused when there is none, and
 * when a setup cannot use it: every way to add one goes through here. A name that Home has
 * only on another server may be meant as the one on GitHub, so its refusal says how to
 * connect that one; which of the two is meant, only the person knows.
 */
export function connectionSource(
  hangarRoot: string,
  connection: string,
  name?: string,
): Extract<SourceAdd, { readonly kind: "repo" }> {
  const found = connectionsOf(hangarRoot).find((c) => c.id === connection);
  const subject = subjectsOf(hangarRoot)[connection];
  const target = subject?.repo ?? subject?.path;
  if (found === undefined || subject === undefined || target === undefined) {
    throw new SessionError("not_found", "No connection has that id.");
  }
  const problem = unusable(found, subject);
  if (problem !== undefined) {
    const { repo } = subject;
    const best =
      repo === undefined ? undefined : subjectsOf(hangarRoot)[connectionTo(hangarRoot, repo) ?? ""];
    const wayOn =
      best !== undefined && otherServerOf(best) !== undefined
        ? ` If you mean the one on GitHub, connect it first, with: crewhaus repo add ${repo}`
        : "";
    throw new SessionError("invalid", `${problem}${wayOn}`);
  }
  return {
    kind: "repo",
    connection,
    binding: name ?? sourceName(target),
    provider: found.provider,
    target,
  };
}

/**
 * The connection to a hosted repository, `owner/name` in any case, when Home has one. The
 * name means the one on GitHub's own server, whichever was added last; one on another server
 * is answered only when no other has the name, so that its own refusal says why.
 */
export function connectionTo(hangarRoot: string, repo: string): string | undefined {
  const subjects = subjectsOf(hangarRoot);
  const named = connectionsOf(hangarRoot).flatMap((c) => {
    const subject = subjects[c.id];
    return subject?.repo?.toLowerCase() === repo.toLowerCase() ? [{ c, subject }] : [];
  });
  const best =
    named.find(({ c, subject }) => unusable(c, subject) === undefined) ??
    named.find(({ subject }) => otherServerOf(subject) === undefined) ??
    named[0];
  return best?.c.id;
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
