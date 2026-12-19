/**
 * The half of `agreement-port.ts` that loads the creation engine: a file of its own, so a
 * command that decides no such request never loads it.
 */
import type { AgreementApprovalPort } from "@crewhaus/control-service";
import { agreementCommitPort } from "@crewhaus/creation-engine";
import { placeholderIssues } from "@crewhaus/hangar-server/spec-commit";

export const commitPort = (hangarRoot: string): AgreementApprovalPort =>
  agreementCommitPort({ hangarRoot, writer: "cli.spec", check: placeholderIssues });
