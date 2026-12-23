/**
 * The half of `agreement-port.ts` that loads the creation engine: a file of its own, so a
 * command that decides no such request never loads it.
 */
import { join } from "node:path";
import type { AgreementApprovalPort } from "@crewhaus/control-service";
import {
  type ApprovalSettings,
  agreementCommitPort,
  approvalSettings,
} from "@crewhaus/creation-engine";
import { placeholderIssues } from "@crewhaus/hangar-server/spec-commit";

export const commitPort = (hangarRoot: string): AgreementApprovalPort =>
  agreementCommitPort({ hangarRoot, writer: "cli.spec", check: placeholderIssues });

export const settingsAsked = (
  hangarRoot: string,
  harnessDir: string,
  subject: Parameters<typeof approvalSettings>[1],
): ApprovalSettings => approvalSettings(join(hangarRoot, "creation"), subject, harnessDir);
