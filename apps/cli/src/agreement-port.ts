/**
 * How a terminal writes what an owner approved of a new harness's settings: the creation
 * engine's port, loaded only when such a request is read or decided.
 */
import type { AgreementApprovalPort } from "@crewhaus/control-service";
import type { ApprovalSettings } from "@crewhaus/creation-engine";

export function cliAgreementPort(hangarRoot: string): AgreementApprovalPort {
  let port: Promise<AgreementApprovalPort> | undefined;
  const loaded = (): Promise<AgreementApprovalPort> => {
    port ??= import("./agreement-commit").then(({ commitPort }) => commitPort(hangarRoot));
    return port;
  };
  return {
    read: async (harnessDir, row) => (await loaded()).read(harnessDir, row),
    commit: async (harnessDir, row) => (await loaded()).commit(harnessDir, row),
  };
}

/** What an owner is asked to approve, in words, read through the same engine. */
export async function cliAgreementSettings(
  hangarRoot: string,
  harnessDir: string,
  subject: Parameters<typeof import("./agreement-commit")["settingsAsked"]>[2],
): Promise<ApprovalSettings> {
  return (await import("./agreement-commit")).settingsAsked(hangarRoot, harnessDir, subject);
}
