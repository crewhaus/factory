/**
 * `homeAuthorizeActor`: the one `authorizeActor` every head passes `wireControl`, so a
 * command dispatched from its receipt, when it is submitted, recovered or started as a job,
 * is checked against Home's access records as they are at that moment, from Home and from
 * the CLI alike.
 */
import {
  type AccessSnapshotRead,
  type AccessTarget,
  type DomainChecker,
  foldSignIn,
  loadAccessSnapshot,
  queuedActorHolds,
} from "@crewhaus/access-control";
import { parseRef } from "@crewhaus/control-contract";
import type { ControlDeps } from "./wire";

export type HomeAuthorizeOptions = {
  /** Home's root, where the access records live. */
  readonly hangarRoot: string;
  /**
   * The groups a registered harness is in, for a grant on a group; `undefined` while the
   * list of harnesses cannot be read.
   */
  readonly groupsOf: (hrn: string) => readonly string[] | undefined;
  readonly now: () => number;
  /** The checkers of the permission domains this head registers; without one, a domain permission is refused. */
  readonly domains?: ReadonlyMap<string, DomainChecker>;
  /**
   * The access records to answer from: a fresh read of Home's by default. A revocation's
   * preview passes the records the revocation would leave.
   */
  readonly read?: () => AccessSnapshotRead;
};

/**
 * Whether a sign-in session still speaks for what was queued through it: `false` once its
 * device was signed out or its member removed (an ended session's reason says so too), and
 * for a session Home does not hold or one that names another principal; `true` otherwise,
 * whether it has expired or its person signed out (neither ends what they queued); and
 * `undefined` while the sign-in records cannot be read.
 */
function sessionHolds(hangarRoot: string, actor: string, sessionRef: string): boolean | undefined {
  const fold = foldSignIn(hangarRoot);
  if (!fold.ok) return undefined;
  const session = fold.sessions.get(sessionRef);
  if (session === undefined || session.principal !== actor) return false;
  if (session.device !== undefined && fold.devices.get(session.device)?.state !== "active") {
    return false;
  }
  return !(
    session.state === "ended" &&
    (session.reason === "device-revoked" || session.reason === "member-removed")
  );
}

/**
 * Whether a receipt's actor still holds its permission on what its target names, through
 * exactly the credential it names when it names one, and only while the sign-in session it
 * names, when it names one, still speaks for it, over a fresh read of the access records:
 * `true`, `false`, or `undefined` while the records are not there to answer. While nothing can
 * tell which groups the harness is in, it counts as in none; a caller that starts nothing may
 * ask to be told instead (`unknownGroups: "undecided"`), and then what may rest on a group is
 * `undefined`. With `at`, as those records would answer at that time.
 */
export function homeAuthorizeActor(
  options: HomeAuthorizeOptions,
): NonNullable<ControlDeps["authorizeActor"]> {
  return (actor, permission, target, credentialRef, sessionRef, how) => {
    if (sessionRef !== undefined) {
      const holds = sessionHolds(options.hangarRoot, actor, sessionRef);
      if (holds !== true) return holds;
    }
    const read = (options.read ?? (() => loadAccessSnapshot(options.hangarRoot)))();
    if (read.state !== "present") return undefined;
    const parsed = parseRef(target);
    const harness =
      "error" in parsed
        ? undefined
        : parsed.kind === "harness"
          ? parsed.id
          : parsed.scope !== "home"
            ? parsed.scope
            : undefined;
    // The one object a `home/<kind>/<id>` target names, for a domain that decides per object.
    const ref =
      "error" in parsed || parsed.scope !== "home" || parsed.kind === "harness"
        ? undefined
        : { kind: parsed.kind, id: parsed.id };
    const holds = (where: AccessTarget): boolean =>
      queuedActorHolds(
        read.snapshot,
        credentialRef !== undefined ? { actor, credentialRef } : { actor },
        permission,
        where,
        {
          now: how?.at ?? options.now(),
          ...(options.domains !== undefined ? { domains: options.domains } : {}),
          ...(ref !== undefined ? { ref } : {}),
        },
      );
    if (harness === undefined) return holds({ scope: "home" });
    const inGroups = (groups: readonly string[]): boolean =>
      holds({ scope: "harness", harness, groups });
    const groups = options.groupsOf(harness);
    if (groups !== undefined || how?.unknownGroups !== "undecided") return inGroups(groups ?? []);
    // A group only adds to what is held. So a yes in none of them stands, and so does a no
    // in every group anyone holds a grant on; between the two, the groups decide.
    if (inGroups([])) return true;
    const named = read.snapshot.grants.flatMap(({ scope }) =>
      scope.startsWith("group:") ? [scope.slice("group:".length)] : [],
    );
    return inGroups(named) ? undefined : false;
  };
}
