/**
 * Who may do what with a profile (#521, part 12): a pure function over one index row.
 * No workspace role implies anything here: a Home owner who is not a profile's owner,
 * custodian or named viewer holds nothing on it.
 */
import type { CustodialBasis } from "@crewhaus/control-contract";
import type { IndexRow } from "@crewhaus/people/vault";

/** The permissions decided on one profile. `people.space.use` is decided on the space. */
export const PERSON_PERMISSIONS = [
  "people.person.read",
  "people.person.write",
  "people.claim.review",
  "people.grant.manage",
  "people.export",
  "people.activity.read",
  "people.erase",
  "people.derived.read",
] as const;

export type PersonPermission = (typeof PERSON_PERMISSIONS)[number];

/**
 * What a custodian may not do, by the basis they keep the profile on. A guardian or carer
 * acts for the person. Someone keeping a profile with the person's agreement, or under an
 * agreement with them, keeps it: they make no copy of it, and they neither let a harness
 * use it nor choose who may see it (`people.grant.manage`), since each of those sends the
 * notes somewhere the agreement did not name. Erasing is never withheld from whoever keeps
 * a profile: one nobody may remove is worse than one removed. A row with no basis it can
 * name withholds export, grant management and erasure.
 */
export const CUSTODIAN_WITHHELD: Readonly<Record<CustodialBasis, readonly PersonPermission[]>> = {
  custodian: [],
  consent: ["people.export", "people.grant.manage"],
  contract: ["people.export", "people.grant.manage"],
};

const UNKNOWN_BASIS: readonly PersonPermission[] = [
  "people.export",
  "people.grant.manage",
  "people.erase",
];

export type PersonVerdict =
  | { readonly allow: true; readonly as: "owner" | "custodian" | "viewer" }
  | { readonly allow: false };

/** Whether `principal` holds `permission` on the profile `entry` describes. */
export function authorizePerson(
  entry: Pick<IndexRow, "owner" | "custodian" | "basisKind" | "viewers">,
  principal: string,
  permission: string,
): PersonVerdict {
  if (!(PERSON_PERMISSIONS as readonly string[]).includes(permission)) return { allow: false };
  const wanted = permission as PersonPermission;
  if (entry.custodian !== undefined && entry.custodian === principal) {
    const withheld =
      entry.basisKind !== undefined && Object.hasOwn(CUSTODIAN_WITHHELD, entry.basisKind)
        ? CUSTODIAN_WITHHELD[entry.basisKind]
        : UNKNOWN_BASIS;
    return withheld.includes(wanted) ? { allow: false } : { allow: true, as: "custodian" };
  }
  if (entry.owner === principal) return { allow: true, as: "owner" };
  if (entry.viewers.includes(principal) && wanted === "people.person.read") {
    return { allow: true, as: "viewer" };
  }
  return { allow: false };
}

/** Whether `principal` may add profiles to a space: only the space's owner, in this release. */
export function authorizeSpace(
  space: { readonly owner: string },
  principal: string,
  permission: string,
): boolean {
  return permission === "people.space.use" && space.owner === principal;
}

/** The role `principal` has on a profile, for listing; `undefined` when none. */
export function roleOn(
  entry: Pick<IndexRow, "owner" | "custodian" | "viewers">,
  principal: string,
): "owner" | "custodian" | "viewer" | undefined {
  if (entry.custodian === principal) return "custodian";
  if (entry.owner === principal) return "owner";
  if (entry.viewers.includes(principal)) return "viewer";
  return undefined;
}

/**
 * A permission-domain request, as access-control hands one to a domain's checker: declared
 * here by shape alone, so this package never imports access-control.
 */
export type PeopleDomainRequest = {
  readonly principal: { readonly id: string };
  readonly permission: string;
  /** The one object asked about; a request that names none is refused. */
  readonly ref?: { readonly kind: string; readonly id: string };
};

export type PeopleDomainVerdict =
  | { readonly allow: true; readonly grant: string }
  | { readonly allow: false; readonly needs: string; readonly role: null };

/**
 * The `people` permission domain's checker: whether the principal holds the permission on
 * the one profile the request names, decided by {@link authorizePerson} over the profile's
 * row as the vault holds it now. Synchronous, and it reads the index alone, never a sealed
 * record. A request with no object, or about anything but a person, is refused.
 */
export function peopleDomainChecker(vault: {
  readonly row: (person: string) => IndexRow | undefined;
}): (request: PeopleDomainRequest) => PeopleDomainVerdict {
  return (request) => {
    const refuse: PeopleDomainVerdict = { allow: false, needs: request.permission, role: null };
    const ref = request.ref;
    if (ref === undefined || ref.kind !== "person") return refuse;
    const row = vault.row(ref.id);
    if (row === undefined) return refuse;
    const verdict = authorizePerson(row, request.principal.id, request.permission);
    return verdict.allow ? { allow: true, grant: `people:${verdict.as}` } : refuse;
  };
}
