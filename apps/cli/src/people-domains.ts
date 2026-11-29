/**
 * The permission domains a CLI head and Home register: `people`, decided per profile by
 * people-service's checker over the vault's index under this Home's root. One definition,
 * so a CLI head decides a domain permission exactly as Home does.
 */
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { peopleDomainChecker } from "@crewhaus/people-service";
import { openVault } from "@crewhaus/people/vault";

/** The domains of a Home at `hangarRoot`, by name. Opening the vault reads nothing. */
export function peopleDomains(hangarRoot: string): Readonly<Record<string, DomainChecker>> {
  const vault = openVault({ root: join(hangarRoot, "people") });
  // A root that cannot hold a vault holds no profile: every people permission is refused.
  const people: DomainChecker = vault.ok
    ? peopleDomainChecker(vault)
    : (request) => ({ allow: false, needs: request.permission, role: null });
  return { people };
}
