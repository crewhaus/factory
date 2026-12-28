/**
 * The invisible characters a masker looks past, and the names it reads without them: `infra-utils`'
 * module, so that every reader has one set.
 */
export {
  UNSEEN_SOURCE,
  holdsUnseen,
  isSecretField,
  isSecretFlag,
  withoutUnseen,
} from "@crewhaus/infra-utils/unseen";
