/**
 * The `authorizeActor` every CLI head passes `wireControl`: the one Home passes, over the
 * access records under this Home's root and the groups the machine's registry gives each
 * harness. A command the CLI dispatches from its receipt, when it submits or recovers it,
 * runs only while its actor still holds the permission. A domain's permission is decided
 * by the same checkers Home registers ({@link peopleDomains}).
 */
import type { DomainChecker } from "@crewhaus/access-control";
import { type ControlDeps, homeAuthorizeActor } from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { peopleDomains } from "./people-domains";

export type CliAuthorityOptions = {
  /** Home's root, where the access records live. */
  readonly hangarRoot: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  /** The permission domains' checkers; the ones Home registers by default. */
  readonly domains?: Readonly<Record<string, DomainChecker>>;
};

export function cliAuthorizeActor(
  options: CliAuthorityOptions,
): NonNullable<ControlDeps["authorizeActor"]> {
  return homeAuthorizeActor({
    hangarRoot: options.hangarRoot,
    // Read per question. While the list of harnesses cannot be read, which groups the
    // harness is in is said not to be known.
    groupsOf: (hrn) => {
      try {
        return (
          openHangarRegistry({ ...(options.env !== undefined ? { env: options.env } : {}) }).get(
            hrn,
            { unreadable: "throw" },
          )?.groups ?? []
        );
      } catch {
        return undefined;
      }
    },
    now: options.now ?? Date.now,
    domains: new Map(Object.entries(options.domains ?? peopleDomains(options.hangarRoot))),
  });
}
