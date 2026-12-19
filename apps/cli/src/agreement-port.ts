/**
 * How a terminal writes what an owner approved of a new harness's settings: the creation
 * engine's port, loaded only when such a request is read or decided.
 */
import type { AgreementApprovalPort } from "@crewhaus/control-service";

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
