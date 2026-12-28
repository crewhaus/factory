/**
 * `@crewhaus/people-service`: profile management for Home and `crewhaus people` (#521,
 * module brief 329). It holds the rules a profile obeys and the people domain's policy;
 * `@crewhaus/people/vault` keeps the records. It never enters a compiled harness.
 */
export {
  type Answer,
  type Done,
  type ExportBuilt,
  type ExportOptions,
  type GrantRevoked,
  type HarnessDataPathEntry,
  NOT_FOUND,
  type PeopleAdmin,
  type PeopleAdminOptions,
  type PersonData,
  type PersonPatch,
  type ReceiptAnswer,
  type ReceiptRequest,
  type ReceiptSettlement,
  type ReceiptsPort,
  type Refused,
  type RequestsUnchecked,
  type RequestsWithdrawn,
  type ReviewInput,
  SAVED_KEY_ROTATION,
  type StoredClaim,
  createPeopleAdmin,
  currentNotes,
} from "./admin";
export {
  ErasureStoppedError,
  GrantsUnreadError,
  type HarnessesLeft,
  ProfileNotChangedError,
  type RebuildInputs,
  changeProfile,
} from "./grants";
export {
  CUSTODIAN_WITHHELD,
  PERSON_PERMISSIONS,
  type PeopleDomainRequest,
  type PeopleDomainVerdict,
  type PersonPermission,
  type PersonVerdict,
  authorizePerson,
  authorizeSpace,
  peopleDomainChecker,
  roleOn,
} from "./policy";
